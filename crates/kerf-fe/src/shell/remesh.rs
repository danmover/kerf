//! The even triangle mesh a thin wall's shells are laid on: the size field and the isotropic remesher of
//! src/analysis/fe/shellMesh.ts (sizeField and remesh), step for step, so that the page and the core lay the very same
//! triangles. Every sum is taken in the same order, ties fall the same way (stable sorts, edges in the order they
//! are first met, the same tree over the triangles searched in the same order), and the length and the arc cosine
//! are the page's own (its hypot, normalised with a compensated sum, and fdlibm's acos), not the platform's.

pub type V3 = [f64; 3];

#[inline]
fn sub(a: V3, b: V3) -> V3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
#[inline]
fn add(a: V3, b: V3) -> V3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}
#[inline]
fn scale(a: V3, s: f64) -> V3 {
    [a[0] * s, a[1] * s, a[2] * s]
}
#[inline]
fn dot(a: V3, b: V3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
#[inline]
fn cross(a: V3, b: V3) -> V3 {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
#[inline]
fn len(a: V3) -> f64 {
    hypot3(a[0], a[1], a[2])
}
#[inline]
fn norm(a: V3) -> V3 {
    let l = len(a);
    let l = if l != 0.0 && !l.is_nan() { l } else { 1.0 };
    [a[0] / l, a[1] / l, a[2] / l]
}
#[inline]
fn pt(p: &[f64], i: usize) -> V3 {
    [p[3 * i], p[3 * i + 1], p[3 * i + 2]]
}
/// Math.min of two: NaN if either is, −0 below +0
#[inline]
fn jmin(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b || (a == b && a.is_sign_negative()) {
        a
    } else {
        b
    }
}
/// Math.max of two: NaN if either is, +0 above −0
#[inline]
fn jmax(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b || (a == b && a.is_sign_positive()) {
        a
    } else {
        b
    }
}
/// a stable sort's order for a − b as the page's comparators give it
#[inline]
fn order(d: f64) -> std::cmp::Ordering {
    if d < 0.0 {
        std::cmp::Ordering::Less
    } else if d > 0.0 {
        std::cmp::Ordering::Greater
    } else {
        std::cmp::Ordering::Equal
    }
}

const DEG: f64 = std::f64::consts::PI / 180.0;
/// Math.cos(30 * DEG), as the page has it
const COS30: f64 = f64::from_bits(0x3feb_b67a_e858_4cab);

/// Math.hypot of three, as V8 works it out: each over the largest, their squares summed with Kahan's compensation.
pub fn hypot3(x: f64, y: f64, z: f64) -> f64 {
    let v = [x, y, z];
    let mut a = [0.0f64; 3];
    let mut nan = false;
    let mut max = 0.0f64;
    for i in 0..3 {
        if v[i].is_nan() {
            nan = true;
        } else {
            a[i] = v[i].abs();
            if a[i] > max {
                max = a[i];
            }
        }
    }
    if max == f64::INFINITY {
        return f64::INFINITY;
    }
    if nan {
        return f64::NAN;
    }
    if max == 0.0 {
        return 0.0;
    }
    let (mut sum, mut comp) = (0.0f64, 0.0f64);
    for x in a {
        let n = x / max;
        let s = n * n - comp;
        let p = sum + s;
        comp = (p - sum) - s;
        sum = p;
    }
    sum.sqrt() * max
}

/// fdlibm's arc cosine (e_acos.c), as Math.acos is: only sums, products, quotients and a square root.
pub fn acos(x: f64) -> f64 {
    let w = |h: u32, l: u32| f64::from_bits(((h as u64) << 32) | l as u64);
    let pi = w(0x400921fb, 0x54442d18);
    let pio2_hi = w(0x3ff921fb, 0x54442d18);
    let pio2_lo = w(0x3c91a626, 0x33145c07);
    let (ps0, ps1, ps2) = (w(0x3fc55555, 0x55555555), w(0xbfd4d612, 0x03eb6f7d), w(0x3fc9c155, 0x0e884455));
    let (ps3, ps4, ps5) = (w(0xbfa48228, 0xb5688f3b), w(0x3f49efe0, 0x7501b288), w(0x3f023de1, 0x0dfdf709));
    let (qs1, qs2, qs3, qs4) = (w(0xc0033a27, 0x1c8a2d4b), w(0x40002ae5, 0x9c598ac8), w(0xbfe6066c, 0x1b8d0159), w(0x3fb3b8c5, 0xb12e9282));
    let bits = x.to_bits();
    let hx = (bits >> 32) as u32 as i32;
    let ix = hx & 0x7fffffff;
    let pq = |z: f64| -> (f64, f64) { (z * (ps0 + z * (ps1 + z * (ps2 + z * (ps3 + z * (ps4 + z * ps5))))), 1.0 + z * (qs1 + z * (qs2 + z * (qs3 + z * qs4)))) };
    if ix >= 0x3ff00000 {
        if ((ix - 0x3ff00000) as u32 | bits as u32) == 0 {
            return if hx > 0 { 0.0 } else { pi + 2.0 * pio2_lo };
        }
        return f64::NAN;
    }
    if ix < 0x3fe00000 {
        if ix <= 0x3c600000 {
            return pio2_hi + pio2_lo;
        }
        let z = x * x;
        let (p, q) = pq(z);
        let r = p / q;
        pio2_hi - (x - (pio2_lo - x * r))
    } else if hx < 0 {
        let z = (1.0 + x) * 0.5;
        let (p, q) = pq(z);
        let s = z.sqrt();
        let r = p / q;
        let w = r * s - pio2_lo;
        pi - 2.0 * (s + w)
    } else {
        let z = (1.0 - x) * 0.5;
        let s = z.sqrt();
        let df = f64::from_bits(s.to_bits() & 0xffff_ffff_0000_0000);
        let c = (z - df * df) / (s + df);
        let (p, q) = pq(z);
        let r = p / q;
        let w = r * s + c;
        2.0 * (df + w)
    }
}

// ---------- a bounding volume tree over triangles, for nearest points ----------

struct BNode {
    lo: V3,
    hi: V3,
    l: i32,
    r: i32,
    first: usize,
    count: usize,
}

/// The nearest point on a triangle: which, the point, its distance squared and the corners' weights there.
#[derive(Clone, Copy)]
pub struct NearHit {
    pub tri: usize,
    pub q: V3,
    pub d2: f64,
    pub w: V3,
}

/// closest point on triangle abc to p (Ericson), with its barycentric weights
fn closest_on_tri(p: V3, a: V3, b: V3, c: V3) -> (V3, V3) {
    let ab = sub(b, a);
    let ac = sub(c, a);
    let ap = sub(p, a);
    let d1 = dot(ab, ap);
    let d2 = dot(ac, ap);
    if d1 <= 0.0 && d2 <= 0.0 {
        return (a, [1.0, 0.0, 0.0]);
    }
    let bp = sub(p, b);
    let d3 = dot(ab, bp);
    let d4 = dot(ac, bp);
    if d3 >= 0.0 && d4 <= d3 {
        return (b, [0.0, 1.0, 0.0]);
    }
    let vc = d1 * d4 - d3 * d2;
    if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
        let v = d1 / (d1 - d3);
        return (add(a, scale(ab, v)), [1.0 - v, v, 0.0]);
    }
    let cp = sub(p, c);
    let d5 = dot(ab, cp);
    let d6 = dot(ac, cp);
    if d6 >= 0.0 && d5 <= d6 {
        return (c, [0.0, 0.0, 1.0]);
    }
    let vb = d5 * d2 - d1 * d6;
    if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
        let w = d2 / (d2 - d6);
        return (add(a, scale(ac, w)), [1.0 - w, 0.0, w]);
    }
    let va = d3 * d6 - d5 * d4;
    if va <= 0.0 && d4 - d3 >= 0.0 && d5 - d6 >= 0.0 {
        let w = (d4 - d3) / (d4 - d3 + (d5 - d6));
        return (add(b, scale(sub(c, b), w)), [0.0, 1.0 - w, w]);
    }
    let den = 1.0 / (va + vb + vc);
    let v = vb * den;
    let w = vc * den;
    (add(a, add(scale(ab, v), scale(ac, w))), [1.0 - v - w, v, w])
}

/// The tree shellMesh.ts's TriBVH builds (halves by the longest spread of the triangles' centres, six to a leaf).
pub struct TriBvh {
    pub p: Vec<f64>,
    pub t: Vec<u32>,
    nodes: Vec<BNode>,
    order: Vec<u32>,
}

impl TriBvh {
    pub fn new(p: Vec<f64>, t: Vec<u32>) -> TriBvh {
        let n = t.len() / 3;
        let mut cen = vec![0.0; 3 * n];
        for k in 0..n {
            for c in 0..3 {
                cen[3 * k + c] = (p[3 * t[3 * k] as usize + c] + p[3 * t[3 * k + 1] as usize + c] + p[3 * t[3 * k + 2] as usize + c]) / 3.0;
            }
        }
        let mut idx: Vec<u32> = (0..n as u32).collect();
        let mut nodes = Vec::new();
        if n > 0 {
            Self::build(&p, &t, &cen, &mut idx, &mut nodes, 0, n);
        }
        TriBvh { p, t, nodes, order: idx }
    }

    fn build(p: &[f64], t: &[u32], cen: &[f64], idx: &mut [u32], nodes: &mut Vec<BNode>, first: usize, count: usize) -> usize {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        let mut clo = [f64::INFINITY; 3];
        let mut chi = [f64::NEG_INFINITY; 3];
        for &k in &idx[first..first + count] {
            let tt = k as usize;
            for j in 0..3 {
                let v = t[3 * tt + j] as usize;
                for c in 0..3 {
                    lo[c] = jmin(lo[c], p[3 * v + c]);
                    hi[c] = jmax(hi[c], p[3 * v + c]);
                }
            }
            for c in 0..3 {
                clo[c] = jmin(clo[c], cen[3 * tt + c]);
                chi[c] = jmax(chi[c], cen[3 * tt + c]);
            }
        }
        let id = nodes.len();
        nodes.push(BNode { lo, hi, l: -1, r: -1, first, count });
        if count <= 6 {
            return id;
        }
        let ext = sub(chi, clo);
        let ax = if ext[0] >= ext[1] && ext[0] >= ext[2] {
            0
        } else if ext[1] >= ext[2] {
            1
        } else {
            2
        };
        if !(ext[ax] > 0.0) {
            return id;
        }
        idx[first..first + count].sort_by(|&a, &b| order(cen[3 * a as usize + ax] - cen[3 * b as usize + ax]));
        let half = count >> 1;
        let l = Self::build(p, t, cen, idx, nodes, first, half);
        let r = Self::build(p, t, cen, idx, nodes, first + half, count - half);
        nodes[id].l = l as i32;
        nodes[id].r = r as i32;
        id
    }

    #[inline]
    fn corner(&self, t: usize, j: usize) -> V3 {
        pt(&self.p, self.t[3 * t + j] as usize)
    }

    /// the nearest point to p on the triangles accept() allows
    pub fn nearest(&self, p: V3, accept: impl Fn(usize) -> bool) -> Option<NearHit> {
        if self.nodes.is_empty() {
            return None;
        }
        let mut best: Option<NearHit> = None;
        let mut bound = f64::INFINITY;
        let box_d2 = |nd: &BNode| {
            let mut s = 0.0;
            for c in 0..3 {
                let v = if p[c] < nd.lo[c] {
                    nd.lo[c] - p[c]
                } else if p[c] > nd.hi[c] {
                    p[c] - nd.hi[c]
                } else {
                    0.0
                };
                s += v * v;
            }
            s
        };
        let mut stack = vec![0usize];
        while let Some(i) = stack.pop() {
            let nd = &self.nodes[i];
            if box_d2(nd) > bound {
                continue;
            }
            if nd.l < 0 {
                for k in nd.first..nd.first + nd.count {
                    let t = self.order[k] as usize;
                    if !accept(t) {
                        continue;
                    }
                    let (q, w) = closest_on_tri(p, self.corner(t, 0), self.corner(t, 1), self.corner(t, 2));
                    let dd = sub(p, q);
                    let d2 = dot(dd, dd);
                    if d2 < bound {
                        bound = d2;
                        best = Some(NearHit { tri: t, q, d2, w });
                    }
                }
            } else {
                let (a, b) = (&self.nodes[nd.l as usize], &self.nodes[nd.r as usize]);
                // nearer box last, so it is searched first
                if box_d2(a) < box_d2(b) {
                    stack.push(nd.r as usize);
                    stack.push(nd.l as usize);
                } else {
                    stack.push(nd.l as usize);
                    stack.push(nd.r as usize);
                }
            }
        }
        best
    }
}

// ---------- edges ----------

/// Each edge once (its corners, the lower first) in the order the triangles first meet it, with its first two
/// triangles and how many share it.
struct Edges {
    ab: Vec<[u32; 2]>,
    tris: Vec<[u32; 2]>,
    count: Vec<u32>,
    /// per corner, its first edge to a higher corner, and each edge's next from the same corner (u32::MAX: none)
    head: Vec<u32>,
    next: Vec<u32>,
}

impl Edges {
    fn new(t: &[u32], nv: usize, alive: Option<&[u8]>) -> Edges {
        let nt = t.len() / 3;
        let mut e = Edges { ab: Vec::with_capacity(3 * nt / 2 + 8), tris: Vec::with_capacity(3 * nt / 2 + 8), count: Vec::with_capacity(3 * nt / 2 + 8), head: vec![u32::MAX; nv], next: Vec::with_capacity(3 * nt / 2 + 8) };
        for tt in 0..nt {
            if let Some(al) = alive {
                if al[tt] == 0 {
                    continue;
                }
            }
            for j in 0..3 {
                let (a, b) = (t[3 * tt + j], t[3 * tt + (j + 1) % 3]);
                let (a, b) = if a < b { (a, b) } else { (b, a) };
                match e.find(a, b) {
                    Some(i) => {
                        if e.count[i] < 2 {
                            e.tris[i][e.count[i] as usize] = tt as u32;
                        }
                        e.count[i] += 1;
                    }
                    None => {
                        let i = e.ab.len() as u32;
                        e.ab.push([a, b]);
                        e.tris.push([tt as u32, u32::MAX]);
                        e.count.push(1);
                        e.next.push(e.head[a as usize]);
                        e.head[a as usize] = i;
                    }
                }
            }
        }
        e
    }

    #[inline]
    fn find(&self, a: u32, b: u32) -> Option<usize> {
        let (a, b) = if a < b { (a, b) } else { (b, a) };
        let mut i = self.head[a as usize];
        while i != u32::MAX {
            if self.ab[i as usize][1] == b {
                return Some(i as usize);
            }
            i = self.next[i as usize];
        }
        None
    }

    #[inline]
    fn len(&self) -> usize {
        self.ab.len()
    }
}

fn tri_normal(p: &[f64], t: &[u32], i: usize) -> V3 {
    let a = pt(p, t[3 * i] as usize);
    let b = pt(p, t[3 * i + 1] as usize);
    let c = pt(p, t[3 * i + 2] as usize);
    cross(sub(b, a), sub(c, a))
}

#[inline]
fn pair_key(a: u32, b: u32) -> u64 {
    let (a, b) = if a < b { (a, b) } else { (b, a) };
    ((a as u64) << 32) | b as u64
}

// ---------- sizes ----------

/// The element size wanted over a surface: at each of its own corners, and at any point on it.
pub struct SizeField {
    /// at the surface's own corners
    pub hv: Vec<f64>,
    h: f64,
    /// the same all over
    all_over: Option<f64>,
    /// at the corners of the surface split finer, and the tree over its triangles
    field: Vec<f64>,
    bvh: Option<TriBvh>,
}

impl SizeField {
    pub fn at(&self, p: V3) -> f64 {
        if let Some(c) = self.all_over {
            return c;
        }
        let bvh = self.bvh.as_ref().unwrap();
        match bvh.nearest(p, |_| true) {
            None => self.h,
            Some(hit) => {
                let t = hit.tri;
                hit.w[0] * self.field[bvh.t[3 * t] as usize] + hit.w[1] * self.field[bvh.t[3 * t + 1] as usize] + hit.w[2] * self.field[bvh.t[3 * t + 2] as usize]
            }
        }
    }
}

/// shellMesh.ts sizeField: h at most, smaller where the surface curves tightly and along tightly curved outlines,
/// never below h_min, growing by at most `grade` per mm away from where it is small, kept on the surface split finer.
pub fn size_field(mp: &[f64], mt: &[u32], mpatch: &[i32], h: f64, h_min: f64, grade: f64) -> SizeField {
    let nv = mp.len() / 3;
    let nt = mt.len() / 3;
    let mut want: Vec<f64> = vec![h; nv];
    let e = Edges::new(mt, nv, None);
    let nrm: Vec<V3> = (0..nt).map(|t| norm(tri_normal(mp, mt, t))).collect();
    let cen: Vec<V3> = (0..nt).map(|t| scale(add(add(pt(mp, mt[3 * t] as usize), pt(mp, mt[3 * t + 1] as usize)), pt(mp, mt[3 * t + 2] as usize)), 1.0 / 3.0)).collect();
    let mut feat_nb: Vec<Vec<u32>> = vec![Vec::new(); nv];
    let mut edge_want: std::collections::HashMap<u64, f64> = std::collections::HashMap::new();
    for i in 0..e.len() {
        let [a, b] = e.ab[i];
        let (au, bu) = (a as usize, b as usize);
        if e.count[i] == 2 && mpatch[e.tris[i][0] as usize] == mpatch[e.tris[i][1] as usize] {
            let (l0, l1) = (e.tris[i][0] as usize, e.tris[i][1] as usize);
            let phi = acos(jmax(-1.0, jmin(1.0, dot(nrm[l0], nrm[l1]))));
            let d = len(sub(cen[l0], cen[l1]));
            if phi > 1e-3 && d > 0.0 {
                // the radius the faces turn on, and a share of it per element
                let w = 0.45 * (d / phi);
                want[au] = jmin(want[au], w);
                want[bu] = jmin(want[bu], w);
                edge_want.insert(pair_key(a, b), w);
            }
        } else {
            feat_nb[au].push(b);
            feat_nb[bu].push(a);
        }
    }
    for v in 0..nv {
        let f = &feat_nb[v];
        if f.len() != 2 {
            continue;
        }
        let p = pt(mp, v);
        let u = sub(p, pt(mp, f[0] as usize));
        let w = sub(pt(mp, f[1] as usize), p);
        let lu = len(u);
        let lw = len(w);
        if !(lu > 0.0 && lw > 0.0) {
            continue;
        }
        let psi = acos(jmax(-1.0, jmin(1.0, dot(u, w) / (lu * lw))));
        if psi < 1e-3 || psi > 40.0 * DEG {
            continue;
        }
        want[v] = jmin(want[v], 0.5 * (((lu + lw) / 2.0) / psi));
    }
    // nowhere smaller than h: h all over
    if want.iter().all(|&w| w >= h) {
        let hc = jmax(h_min, h);
        return SizeField { hv: vec![hc; nv], h, all_over: Some(hc), field: Vec::new(), bvh: None };
    }
    // split every edge longer than h/2 at its middle (a split edge's halves keep its size), each triangle into two,
    // three or four
    let mut p: Vec<f64> = mp.to_vec();
    let mut t: Vec<u32> = mt.to_vec();
    let l_max = h / 2.0;
    for _pass in 0..40 {
        let mut mid: std::collections::HashMap<u64, u32> = std::collections::HashMap::new();
        let n0 = t.len() / 3;
        for tt in 0..n0 {
            for j in 0..3 {
                let (a, b) = (t[3 * tt + j], t[3 * tt + (j + 1) % 3]);
                let k = pair_key(a, b);
                if mid.contains_key(&k) || len(sub(pt(&p, a as usize), pt(&p, b as usize))) <= l_max {
                    continue;
                }
                let c = (p.len() / 3) as u32;
                let (au, bu) = (a as usize, b as usize);
                let m = [(p[3 * au] + p[3 * bu]) / 2.0, (p[3 * au + 1] + p[3 * bu + 1]) / 2.0, (p[3 * au + 2] + p[3 * bu + 2]) / 2.0];
                p.extend_from_slice(&m);
                let w = jmin(h, edge_want.get(&k).copied().unwrap_or(h));
                want.push(w);
                mid.insert(k, c);
                if w < h {
                    edge_want.insert(pair_key(a, c), w);
                    edge_want.insert(pair_key(c, b), w);
                }
            }
        }
        if mid.is_empty() {
            break;
        }
        let mut out: Vec<u32> = Vec::with_capacity(4 * t.len());
        for tt in 0..n0 {
            let v = [t[3 * tt], t[3 * tt + 1], t[3 * tt + 2]];
            let ms: [i64; 3] = std::array::from_fn(|j| mid.get(&pair_key(v[j], v[(j + 1) % 3])).map(|&x| x as i64).unwrap_or(-1));
            let k = ms.iter().filter(|&&x| x >= 0).count();
            let m = |j: usize| ms[j] as u32;
            if k == 0 {
                out.extend_from_slice(&v);
            } else if k == 3 {
                out.extend_from_slice(&[v[0], m(0), m(2), m(0), v[1], m(1), m(2), m(1), v[2], m(0), m(1), m(2)]);
            } else if k == 1 {
                let j = ms.iter().position(|&x| x >= 0).unwrap();
                let (a, b, c) = (v[j], v[(j + 1) % 3], v[(j + 2) % 3]);
                out.extend_from_slice(&[a, m(j), c, m(j), b, c]);
            } else {
                // the edge left whole is c→a: its two others split at x (a→b) and y (b→c); the rest across its shorter
                // diagonal
                let j = ms.iter().position(|&x| x < 0).unwrap();
                let (c, a, b) = (v[j], v[(j + 1) % 3], v[(j + 2) % 3]);
                let (x, y) = (m((j + 1) % 3), m((j + 2) % 3));
                out.extend_from_slice(&[x, b, y]);
                if len(sub(pt(&p, a as usize), pt(&p, y as usize))) <= len(sub(pt(&p, x as usize), pt(&p, c as usize))) {
                    out.extend_from_slice(&[a, x, y, a, y, c]);
                } else {
                    out.extend_from_slice(&[a, x, c, x, y, c]);
                }
            }
        }
        t = out;
    }
    let n = p.len() / 3;
    let mut hv: Vec<f64> = (0..n).map(|v| jmax(h_min, want[v])).collect();
    // grade outward: Dijkstra over the edges
    let mut nb: Vec<Vec<u32>> = vec![Vec::new(); n];
    {
        let mut seen: std::collections::HashSet<u64> = std::collections::HashSet::new();
        for tt in 0..t.len() / 3 {
            for j in 0..3 {
                let (a, b) = (t[3 * tt + j], t[3 * tt + (j + 1) % 3]);
                if !seen.insert(pair_key(a, b)) {
                    continue;
                }
                nb[a as usize].push(b);
                nb[b as usize].push(a);
            }
        }
    }
    let mut heap: Vec<(f64, u32)> = Vec::new();
    let push = |heap: &mut Vec<(f64, u32)>, x: (f64, u32)| {
        heap.push(x);
        let mut i = heap.len() - 1;
        while i > 0 {
            let pi = (i - 1) >> 1;
            if heap[pi].0 <= heap[i].0 {
                break;
            }
            heap.swap(pi, i);
            i = pi;
        }
    };
    let pop = |heap: &mut Vec<(f64, u32)>| -> (f64, u32) {
        let top = heap[0];
        let last = heap.pop().unwrap();
        if !heap.is_empty() {
            heap[0] = last;
            let mut i = 0;
            loop {
                let l = 2 * i + 1;
                let r = l + 1;
                let mut s = i;
                if l < heap.len() && heap[l].0 < heap[s].0 {
                    s = l;
                }
                if r < heap.len() && heap[r].0 < heap[s].0 {
                    s = r;
                }
                if s == i {
                    break;
                }
                heap.swap(s, i);
                i = s;
            }
        }
        top
    };
    for v in 0..n {
        if hv[v] < h {
            push(&mut heap, (hv[v], v as u32));
        }
    }
    while !heap.is_empty() {
        let (hh, v) = pop(&mut heap);
        if hh > hv[v as usize] {
            continue;
        }
        let pv = pt(&p, v as usize);
        for &w in &nb[v as usize] {
            let cand = hh + grade * len(sub(pt(&p, w as usize), pv));
            if cand < hv[w as usize] {
                hv[w as usize] = cand;
                push(&mut heap, (cand, w));
            }
        }
    }
    SizeField { hv: hv[..nv].to_vec(), h, all_over: None, field: hv, bvh: Some(TriBvh::new(p, t)) }
}

// ---------- the display's creases and outlines ----------

/// The display's creases and outlines as pieces (corner pairs), and the nearest point on them (shellMesh.ts
/// featurePieces).
struct FeaturePieces {
    segs: Vec<u32>,
    cell: f64,
    grid: std::collections::HashMap<(i64, i64, i64), Vec<u32>>,
}

impl FeaturePieces {
    fn new(p: &[f64], t: &[u32], patch: &[i32]) -> Option<FeaturePieces> {
        let ns = p.len() / 3;
        let e = Edges::new(t, ns, None);
        let mut segs: Vec<u32> = Vec::new();
        for i in 0..e.len() {
            if e.count[i] != 2 || patch[e.tris[i][0] as usize] != patch[e.tris[i][1] as usize] {
                segs.extend_from_slice(&e.ab[i]);
            }
        }
        let mut cell = 0.0f64;
        for i in (0..segs.len()).step_by(2) {
            cell = jmax(cell, len(sub(pt(p, segs[i] as usize), pt(p, segs[i + 1] as usize))));
        }
        if !(cell > 0.0) {
            return None;
        }
        let cell_of = |x: f64| (x / cell).floor() as i64;
        let mut grid: std::collections::HashMap<(i64, i64, i64), Vec<u32>> = std::collections::HashMap::new();
        for i in (0..segs.len()).step_by(2) {
            let a = pt(p, segs[i] as usize);
            let b = pt(p, segs[i + 1] as usize);
            let lo: [i64; 3] = std::array::from_fn(|c| cell_of(jmin(a[c], b[c]) - 1e-6 * cell));
            let hi: [i64; 3] = std::array::from_fn(|c| cell_of(jmax(a[c], b[c]) + 1e-6 * cell));
            for x in lo[0]..=hi[0] {
                for y in lo[1]..=hi[1] {
                    for z in lo[2]..=hi[2] {
                        grid.entry((x, y, z)).or_default().push(i as u32);
                    }
                }
            }
        }
        Some(FeaturePieces { segs, cell, grid })
    }

    /// the piece nearest p (its first corner's place in segs), how far along it and how far off
    fn nearest(&self, p_src: &[f64], p: V3) -> Option<(usize, f64, f64)> {
        let cell_of = |x: f64| (x / self.cell).floor() as i64;
        let (mut best, mut bd, mut bs) = (usize::MAX, f64::INFINITY, 0.0);
        for x in -1..=1 {
            for y in -1..=1 {
                for z in -1..=1 {
                    if let Some(list) = self.grid.get(&(cell_of(p[0]) + x, cell_of(p[1]) + y, cell_of(p[2]) + z)) {
                        for &i in list {
                            let i = i as usize;
                            let a = pt(p_src, self.segs[i] as usize);
                            let ab = sub(pt(p_src, self.segs[i + 1] as usize), a);
                            let l2 = dot(ab, ab);
                            let f = if l2 > 0.0 { jmax(0.0, jmin(1.0, dot(sub(p, a), ab) / l2)) } else { 0.0 };
                            let d = len(sub(p, add(a, scale(ab, f))));
                            if d < bd {
                                (bd, best, bs) = (d, i, f);
                            }
                        }
                    }
                }
            }
        }
        if best == usize::MAX {
            None
        } else {
            Some((best, bs, bd))
        }
    }
}

// ---------- isotropic remeshing ----------

/// A surface mesh: corners (3 numbers each), triangles (3 corners each) and each triangle's smooth patch.
pub struct Surface {
    pub p: Vec<f64>,
    pub t: Vec<u32>,
    pub patch: Vec<i32>,
}

struct Remesher<'a> {
    src: &'a Surface,
    bvh: TriBvh,
    feat: Option<FeaturePieces>,
    size: &'a SizeField,
    p: Vec<f64>,
    t: Vec<u32>,
    patch: Vec<i32>,
    hv: Vec<f64>,
    alive: Vec<u8>,
}

impl Remesher<'_> {
    #[inline]
    fn nv(&self) -> usize {
        self.p.len() / 3
    }
    #[inline]
    fn nt(&self) -> usize {
        self.t.len() / 3
    }
    #[inline]
    fn elen(&self, a: usize, b: usize) -> f64 {
        let p = &self.p;
        hypot3(p[3 * a] - p[3 * b], p[3 * a + 1] - p[3 * b + 1], p[3 * a + 2] - p[3 * b + 2])
    }
    #[inline]
    fn want(&self, a: usize, b: usize) -> f64 {
        0.5 * (self.hv[a] + self.hv[b])
    }
    #[inline]
    fn tnorm(&self, a: usize, b: usize, c: usize) -> V3 {
        let pa = pt(&self.p, a);
        cross(sub(pt(&self.p, b), pa), sub(pt(&self.p, c), pa))
    }
    #[inline]
    fn tv(&self, t: usize, j: usize) -> usize {
        self.t[3 * t + j] as usize
    }

    fn compact(&mut self) {
        let nt = self.nt();
        let mut used = vec![-1i64; self.nv()];
        let mut nt_: Vec<u32> = Vec::with_capacity(self.t.len());
        let mut npatch: Vec<i32> = Vec::with_capacity(nt);
        for t in 0..nt {
            if self.alive[t] == 0 {
                continue;
            }
            nt_.extend_from_slice(&self.t[3 * t..3 * t + 3]);
            npatch.push(self.patch[t]);
        }
        let mut np: Vec<f64> = Vec::with_capacity(self.p.len());
        let mut nh: Vec<f64> = Vec::with_capacity(self.hv.len());
        for x in nt_.iter_mut() {
            let v = *x as usize;
            if used[v] < 0 {
                used[v] = (np.len() / 3) as i64;
                np.extend_from_slice(&self.p[3 * v..3 * v + 3]);
                nh.push(self.hv[v]);
            }
            *x = used[v] as u32;
        }
        self.p = np;
        self.t = nt_;
        self.patch = npatch;
        self.hv = nh;
        self.alive = vec![1; self.nt()];
    }

    /// creases and outlines: an edge with other than two triangles, or two from different patches
    #[inline]
    fn is_feature(&self, e: &Edges, i: usize) -> bool {
        e.count[i] != 2 || self.patch[e.tris[i][0] as usize] != self.patch[e.tris[i][1] as usize]
    }

    fn vertex_tris(&self) -> Vec<Vec<u32>> {
        let mut vt: Vec<Vec<u32>> = vec![Vec::new(); self.nv()];
        for t in 0..self.nt() {
            if self.alive[t] != 0 {
                for j in 0..3 {
                    vt[self.tv(t, j)].push(t as u32);
                }
            }
        }
        vt
    }

    /// 0: free, 1: on a crease or outline, 2: a corner that never moves; and each corner's neighbours along them
    fn kinds(&self, e: &Edges) -> (Vec<u8>, Vec<Vec<u32>>) {
        let nv = self.nv();
        let mut fnb: Vec<Vec<u32>> = vec![Vec::new(); nv];
        for i in 0..e.len() {
            if self.is_feature(e, i) {
                let [a, b] = e.ab[i];
                fnb[a as usize].push(b);
                fnb[b as usize].push(a);
            }
        }
        let mut kind = vec![0u8; nv];
        for v in 0..nv {
            let f = &fnb[v];
            if f.is_empty() {
                continue;
            }
            if f.len() != 2 {
                kind[v] = 2;
                continue;
            }
            let u = norm(sub(pt(&self.p, v), pt(&self.p, f[0] as usize)));
            let w = norm(sub(pt(&self.p, f[1] as usize), pt(&self.p, v)));
            kind[v] = if dot(u, w) < COS30 { 2 } else { 1 };
        }
        (kind, fnb)
    }

    fn split_pass(&mut self) -> usize {
        let nv = self.nv();
        let e = Edges::new(&self.t, nv, Some(&self.alive));
        let mut list: Vec<(usize, usize, f64, usize)> = Vec::new();
        for i in 0..e.len() {
            if e.count[i] > 2 {
                continue;
            }
            let [a, b] = e.ab[i];
            let (a, b) = (a as usize, b as usize);
            let l = self.elen(a, b);
            if l > (4.0 / 3.0) * self.want(a, b) {
                list.push((a, b, l, i));
            }
        }
        list.sort_by(|x, y| order(y.2 - x.2));
        let mut dirty = vec![0u8; self.nt() + 2 * list.len()];
        let mut n = 0;
        for &(ea, eb, el, ei) in &list {
            let nl = e.count[ei] as usize;
            let tris = &e.tris[ei][..nl];
            if tris.iter().any(|&t| dirty[t as usize] != 0) {
                continue;
            }
            let m = self.nv();
            let p = &self.p;
            let mut q: V3 = [(p[3 * ea] + p[3 * eb]) / 2.0, (p[3 * ea + 1] + p[3 * eb + 1]) / 2.0, (p[3 * ea + 2] + p[3 * eb + 2]) / 2.0];
            // on a crease or outline: onto the display's
            if let Some(feat) = &self.feat {
                if self.is_feature(&e, ei) {
                    if let Some((i, f, d)) = feat.nearest(&self.src.p, q) {
                        if d < 0.25 * el {
                            let a = pt(&self.src.p, feat.segs[i] as usize);
                            q = add(a, scale(sub(pt(&self.src.p, feat.segs[i + 1] as usize), a), f));
                        }
                    }
                }
            }
            self.p.extend_from_slice(&q);
            self.hv.push(self.size.at(q));
            for &t in tris {
                let t = t as usize;
                let mut k = 0;
                while !((self.tv(t, k) == ea && self.tv(t, (k + 1) % 3) == eb) || (self.tv(t, k) == eb && self.tv(t, (k + 1) % 3) == ea)) {
                    k += 1;
                }
                let (u, v, c) = (self.t[3 * t + k], self.t[3 * t + (k + 1) % 3], self.t[3 * t + (k + 2) % 3]);
                self.t[3 * t] = u;
                self.t[3 * t + 1] = m as u32;
                self.t[3 * t + 2] = c;
                let nt = self.nt();
                self.t.extend_from_slice(&[m as u32, v, c]);
                let pt_ = self.patch[t];
                self.patch.push(pt_);
                self.alive.push(1);
                dirty[t] = 1;
                dirty[nt] = 1;
            }
            n += 1;
        }
        n
    }

    /// Collapses edges shorter than 0.8 of the size wanted, shortest first, the corner → triangle lists and crease
    /// links kept up to date as it goes.
    fn collapse_pass(&mut self) -> usize {
        let nv = self.nv();
        let e = Edges::new(&self.t, nv, Some(&self.alive));
        let mut vt = self.vertex_tris();
        let (kind, mut fnb) = self.kinds(&e);
        let mut list: Vec<(usize, usize, f64)> = Vec::new();
        for i in 0..e.len() {
            if e.count[i] > 2 {
                continue;
            }
            let [a, b] = e.ab[i];
            let (a, b) = (a as usize, b as usize);
            let l = self.elen(a, b);
            if l < 0.8 * self.want(a, b) {
                list.push((a, b, l));
            }
        }
        list.sort_by(|x, y| order(x.2 - y.2));
        let mut gone = vec![0u8; nv];
        let mut mark = vec![0i64; nv];
        let mut stamp: i64 = 0;
        let mut tris: Vec<u32> = Vec::new();
        let mut n = 0;
        for &(ea, eb, _) in &list {
            if gone[ea] != 0 || gone[eb] != 0 {
                continue;
            }
            tris.clear();
            for &t in &vt[ea] {
                let t = t as usize;
                if self.tv(t, 0) == eb || self.tv(t, 1) == eb || self.tv(t, 2) == eb {
                    tris.push(t as u32);
                }
            }
            if tris.is_empty() || tris.len() > 2 {
                continue;
            }
            if !(self.elen(ea, eb) < 0.8 * self.want(ea, eb)) {
                continue;
            }
            if self.try_collapse(ea, eb, &tris, &kind, &mut fnb, &mut vt, &mut gone, &mut mark, &mut stamp) || self.try_collapse(eb, ea, &tris, &kind, &mut fnb, &mut vt, &mut gone, &mut mark, &mut stamp) {
                n += 1;
            }
        }
        self.compact();
        n
    }

    #[allow(clippy::too_many_arguments)]
    fn try_collapse(&mut self, a: usize, b: usize, tris: &[u32], kind: &[u8], fnb: &mut [Vec<u32>], vt: &mut [Vec<u32>], gone: &mut [u8], mark: &mut [i64], stamp: &mut i64) -> bool {
        if kind[a] == 2 {
            return false;
        }
        let feat = tris.len() != 2 || self.patch[tris[0] as usize] != self.patch[tris[1] as usize];
        let mut c: i64 = -1;
        if kind[a] == 1 {
            if !feat || fnb[a].len() != 2 || !fnb[a].contains(&(b as u32)) {
                return false;
            }
            // along a crease: only where the crease runs nearly straight through a
            c = if fnb[a][0] as usize == b { fnb[a][1] } else { fnb[a][0] } as i64;
            if c as usize == b {
                return false;
            }
            let cu = c as usize;
            let bc = sub(pt(&self.p, cu), pt(&self.p, b));
            let lbc = len(bc);
            if !(lbc > 0.0) {
                return false;
            }
            let off = len(cross(sub(pt(&self.p, a), pt(&self.p, b)), bc)) / lbc;
            if off > 0.16 * jmin(self.elen(a, b), self.elen(a, cu)) {
                return false;
            }
        } else if feat {
            return false;
        }
        // keeps the surface a surface: a and b share only the corners across their edge
        *stamp += 3;
        let s = *stamp;
        for &t in tris {
            for j in 0..3 {
                mark[self.tv(t as usize, j)] = s + 2;
            }
        }
        for &t in &vt[a] {
            for j in 0..3 {
                let v = self.tv(t as usize, j);
                if mark[v] != s + 2 {
                    mark[v] = s + 1;
                }
            }
        }
        for &t in &vt[b] {
            for j in 0..3 {
                if mark[self.tv(t as usize, j)] == s + 1 {
                    return false;
                }
            }
        }
        // no triangle turns over or grows an edge too long, with b where it ends up
        let mid: Option<V3> = if kind[a] == 0 && kind[b] == 0 { Some(scale(add(pt(&self.p, a), pt(&self.p, b)), 0.5)) } else { None };
        let pb = mid.unwrap_or_else(|| pt(&self.p, b));
        let at = |v: usize| if v == a || v == b { pb } else { pt(&self.p, v) };
        for (from_a, list) in [(true, &vt[a]), (false, &vt[b])] {
            for &t in list.iter() {
                if tris.contains(&t) {
                    continue;
                }
                let t = t as usize;
                let (v0, v1, v2) = (self.tv(t, 0), self.tv(t, 1), self.tv(t, 2));
                let before = self.tnorm(v0, v1, v2);
                let q0 = at(v0);
                let na2 = cross(sub(at(v1), q0), sub(at(v2), q0));
                let la = len(na2);
                let lb = len(before);
                if !(la > 1e-12 * (lb + 1e-30)) || dot(na2, before) < 0.7 * la * lb {
                    return false;
                }
                // an edge already too long (split later anyway) may stay so, growing a little; no other may become
                // too long
                for v in [v0, v1, v2] {
                    if v == a || v == b {
                        continue;
                    }
                    let l = len(sub(pt(&self.p, v), pb));
                    if l > (4.0 / 3.0) * self.want(v, b) {
                        let was = if from_a { self.elen(v, a) } else { self.elen(v, b) };
                        if !(was > (4.0 / 3.0) * self.want(v, b)) || l > 1.05 * was {
                            return false;
                        }
                    }
                }
            }
        }
        // collapse: a's triangles go to b, the ones across the edge go
        for &t in tris {
            let t = t as usize;
            self.alive[t] = 0;
            for j in 0..3 {
                let v = self.tv(t, j);
                if v != a {
                    if let Some(i) = vt[v].iter().position(|&x| x as usize == t) {
                        vt[v].remove(i);
                    }
                }
            }
        }
        let va = std::mem::take(&mut vt[a]);
        for &t in &va {
            let tu = t as usize;
            if self.alive[tu] == 0 {
                continue;
            }
            for j in 0..3 {
                if self.tv(tu, j) == a {
                    self.t[3 * tu + j] = b as u32;
                }
            }
            vt[b].push(t);
        }
        gone[a] = 1;
        // the crease now runs b – c
        if c >= 0 {
            let cu = c as u32;
            for x in fnb[b].iter_mut() {
                if *x as usize == a {
                    *x = cu;
                }
            }
            for x in fnb[c as usize].iter_mut() {
                if *x as usize == a {
                    *x = b as u32;
                }
            }
        }
        // two free corners meet halfway (b keeps its place when it sits on a crease)
        if let Some(m) = mid {
            self.p[3 * b] = m[0];
            self.p[3 * b + 1] = m[1];
            self.p[3 * b + 2] = m[2];
            self.hv[b] = 0.5 * (self.hv[a] + self.hv[b]);
        }
        true
    }

    fn flip_pass(&mut self, delaunay: bool) -> usize {
        let nv = self.nv();
        let e = Edges::new(&self.t, nv, Some(&self.alive));
        let mut val = vec![0i32; nv];
        let mut boundary = vec![0u8; nv];
        for i in 0..e.len() {
            let [a, b] = e.ab[i];
            val[a as usize] += 1;
            val[b as usize] += 1;
            if e.count[i] == 1 {
                boundary[a as usize] = 1;
                boundary[b as usize] = 1;
            }
        }
        let mut dirty = vec![0u8; self.nt()];
        let mut n = 0;
        for i in 0..e.len() {
            if e.count[i] != 2 || self.patch[e.tris[i][0] as usize] != self.patch[e.tris[i][1] as usize] {
                continue;
            }
            let (t1, t2) = (e.tris[i][0] as usize, e.tris[i][1] as usize);
            if dirty[t1] != 0 || dirty[t2] != 0 {
                continue;
            }
            let [a0, b0] = e.ab[i];
            let (a0, b0) = (a0 as usize, b0 as usize);
            // t1 runs a → b, t2 runs b → a
            let mut j = 0;
            while !(self.tv(t1, j) == a0 || self.tv(t1, j) == b0) || !(self.tv(t1, (j + 1) % 3) == a0 || self.tv(t1, (j + 1) % 3) == b0) {
                j += 1;
            }
            let (a, b, c) = (self.tv(t1, j), self.tv(t1, (j + 1) % 3), self.tv(t1, (j + 2) % 3));
            let mut d: i64 = -1;
            for k in 0..3 {
                let x = self.tv(t2, k);
                if x != a && x != b {
                    d = x as i64;
                }
            }
            if d < 0 || c as i64 == d || e.find(c as u32, d as u32).is_some() {
                continue;
            }
            let d = d as usize;
            if delaunay {
                let ang = |o: usize, x: usize, y: usize| {
                    let u = sub(pt(&self.p, x), pt(&self.p, o));
                    let w = sub(pt(&self.p, y), pt(&self.p, o));
                    let lw = len(u) * len(w);
                    let lw = if lw != 0.0 && !lw.is_nan() { lw } else { 1.0 };
                    acos(jmax(-1.0, jmin(1.0, dot(u, w) / lw)))
                };
                if ang(c, a, b) + ang(d, b, a) <= std::f64::consts::PI + 1e-3 {
                    continue;
                }
                if val[c] >= 9 || val[d] >= 9 {
                    continue;
                }
            } else {
                let tg = |v: usize| if boundary[v] != 0 { 4 } else { 6 };
                let dev = |v: usize, x: i32| ((x - tg(v)) * (x - tg(v))) as i64;
                let before = dev(a, val[a]) + dev(b, val[b]) + dev(c, val[c]) + dev(d, val[d]);
                let after = dev(a, val[a] - 1) + dev(b, val[b] - 1) + dev(c, val[c] + 1) + dev(d, val[d] + 1);
                if after >= before {
                    continue;
                }
            }
            let n1 = norm(self.tnorm(a, b, c));
            let n2 = norm(self.tnorm(b, a, d));
            let avg = norm(add(n1, n2));
            let m1 = self.tnorm(c, a, d);
            let m2 = self.tnorm(d, b, c);
            let l1 = len(m1);
            let l2 = len(m2);
            if !(l1 > 0.0 && l2 > 0.0) || dot(m1, avg) < 0.5 * l1 || dot(m2, avg) < 0.5 * l2 {
                continue;
            }
            // keeps triangles from getting much worse: the new shortest height no less than half the old
            let q = |x: usize, y: usize, z: usize| {
                let ar = len(self.tnorm(x, y, z));
                let lm = jmax(jmax(self.elen(x, y), self.elen(y, z)), self.elen(z, x));
                ar / (lm * lm)
            };
            if !delaunay && jmin(q(c, a, d), q(d, b, c)) < 0.5 * jmin(q(a, b, c), q(b, a, d)) {
                continue;
            }
            self.t[3 * t1] = c as u32;
            self.t[3 * t1 + 1] = a as u32;
            self.t[3 * t1 + 2] = d as u32;
            self.t[3 * t2] = d as u32;
            self.t[3 * t2 + 1] = b as u32;
            self.t[3 * t2 + 2] = c as u32;
            val[a] -= 1;
            val[b] -= 1;
            val[c] += 1;
            val[d] += 1;
            dirty[t1] = 1;
            dirty[t2] = 1;
            n += 1;
        }
        n
    }

    fn smooth_pass(&mut self) {
        let nv = self.nv();
        let e = Edges::new(&self.t, nv, Some(&self.alive));
        let vt = self.vertex_tris();
        let (kind, _) = self.kinds(&e);
        let mut next: Vec<Option<V3>> = vec![None; nv];
        for v in 0..nv {
            if kind[v] != 0 || vt[v].is_empty() {
                continue;
            }
            let mut c: V3 = [0.0; 3];
            let mut nn: V3 = [0.0; 3];
            let mut wsum = 0.0;
            for &t in &vt[v] {
                let t = t as usize;
                let tn = self.tnorm(self.tv(t, 0), self.tv(t, 1), self.tv(t, 2));
                let ar = len(tn);
                let g = scale(add(add(pt(&self.p, self.tv(t, 0)), pt(&self.p, self.tv(t, 1))), pt(&self.p, self.tv(t, 2))), 1.0 / 3.0);
                c = add(c, scale(g, ar));
                nn = add(nn, tn);
                wsum += ar;
            }
            if !(wsum > 0.0) {
                continue;
            }
            c = scale(c, 1.0 / wsum);
            let nrm = norm(nn);
            let p = pt(&self.p, v);
            let mut d = sub(c, p);
            d = sub(d, scale(nrm, dot(d, nrm)));
            let q = add(p, scale(d, 0.7));
            let pp = self.patch[vt[v][0] as usize];
            let src_patch = &self.src.patch;
            let hit = self.bvh.nearest(q, |t| src_patch[t] == pp);
            next[v] = Some(match hit {
                Some(h) => h.q,
                None => q,
            });
            if let Some(h) = hit {
                self.hv[v] = self.size.at(h.q);
            }
        }
        // move, then put back any corner whose triangles turned over, until none has
        let old = self.p.clone();
        let mut moved = vec![0u8; nv];
        for v in 0..nv {
            if let Some(q) = next[v] {
                self.p[3 * v] = q[0];
                self.p[3 * v + 1] = q[1];
                self.p[3 * v + 2] = q[2];
                moved[v] = 1;
            }
        }
        let turned = |p: &[f64], t: usize| {
            let vs = [self.t[3 * t] as usize, self.t[3 * t + 1] as usize, self.t[3 * t + 2] as usize];
            let before = cross(sub(pt(&old, vs[1]), pt(&old, vs[0])), sub(pt(&old, vs[2]), pt(&old, vs[0])));
            let pa = pt(p, vs[0]);
            let after = cross(sub(pt(p, vs[1]), pa), sub(pt(p, vs[2]), pa));
            dot(before, after) < 0.2 * len(before) * len(after) || len(after) < 1e-3 * len(before)
        };
        let mut changed = true;
        while changed {
            changed = false;
            for v in 0..nv {
                if moved[v] == 0 || !vt[v].iter().any(|&t| turned(&self.p, t as usize)) {
                    continue;
                }
                self.p[3 * v] = old[3 * v];
                self.p[3 * v + 1] = old[3 * v + 1];
                self.p[3 * v + 2] = old[3 * v + 2];
                moved[v] = 0;
                changed = true;
            }
        }
    }
}

/// shellMesh.ts remesh: an even triangle mesh over the surface, its edges near the size field's sizes, creases and
/// outlines kept (split onto the display's and shortened along themselves only, their corners never moving), every
/// triangle keeping the patch it came from.
pub fn remesh(src: &Surface, size: &SizeField, iterations: usize) -> Surface {
    let mut r = Remesher {
        src,
        bvh: TriBvh::new(src.p.clone(), src.t.clone()),
        feat: FeaturePieces::new(&src.p, &src.t, &src.patch),
        size,
        p: src.p.clone(),
        t: src.t.clone(),
        patch: src.patch.clone(),
        hv: size.hv.clone(),
        alive: vec![1; src.t.len() / 3],
    };
    // the display's tessellation has runs of short edges: take them out first
    for _ in 0..3 {
        if r.collapse_pass() == 0 {
            break;
        }
    }
    for _ in 0..iterations {
        for _ in 0..10 {
            if r.split_pass() == 0 {
                break;
            }
        }
        r.compact();
        let mut before = r.nt();
        for _ in 0..25 {
            let n = r.collapse_pass();
            if n == 0 || r.nt() as f64 > 0.995 * before as f64 {
                break;
            }
            before = r.nt();
        }
        for _ in 0..3 {
            if r.flip_pass(false) == 0 {
                break;
            }
        }
        r.smooth_pass();
    }
    for _ in 0..4 {
        if r.flip_pass(true) == 0 {
            break;
        }
    }
    r.smooth_pass();
    r.compact();
    Surface { p: r.p, t: r.t, patch: r.patch }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hypot_and_acos_as_the_page_has_them() {
        // values Node gives (Math.hypot, Math.acos), bit for bit
        assert_eq!(hypot3(3.0, 4.0, 0.0), 5.0);
        assert_eq!(hypot3(0.0, -0.0, 0.0), 0.0);
        assert_eq!(acos(1.0), 0.0);
        assert_eq!(acos(0.5).to_bits(), 1.0471975511965979f64.to_bits());
        assert_eq!(acos(-1.0), std::f64::consts::PI);
        assert_eq!(COS30, (30.0 * DEG).cos());
    }

    /// a flat plate with a round hole, as rings of points out from the hole, two triangles a quad
    fn annulus(r: f64, n: usize, k: usize) -> Surface {
        let mut p = Vec::new();
        for j in 0..=k {
            let rr = r * 5f64.powf(j as f64 / k as f64);
            for i in 0..n {
                let a = -2.0 * std::f64::consts::PI * i as f64 / n as f64;
                p.extend_from_slice(&[rr * a.cos(), rr * a.sin(), 0.0]);
            }
        }
        let id = |i: usize, j: usize| (j * n + i % n) as u32;
        let mut t = Vec::new();
        for j in 0..k {
            for i in 0..n {
                let (a, b, c, d) = (id(i, j), id(i + 1, j), id(i + 1, j + 1), id(i, j + 1));
                t.extend_from_slice(&[a, b, c, a, c, d]);
            }
        }
        let nt = t.len() / 3;
        Surface { p, t, patch: vec![0; nt] }
    }

    #[test]
    fn lays_an_even_mesh_round_a_hole() {
        let s = annulus(10.0, 64, 12);
        for (h, h_min) in [(3.0, 0.6), (6.0, 0.8)] {
            let f = size_field(&s.p, &s.t, &s.patch, h, h_min, 0.35);
            let m = remesh(&s, &f, 6);
            let nt = m.t.len() / 3;
            assert!(nt > 100, "{nt} triangles");
            // every triangle the right way up, its edges near the size
            let mut long = 0.0f64;
            for t in 0..nt {
                let [a, b, c] = [0, 1, 2].map(|j| pt(&m.p, m.t[3 * t + j] as usize));
                assert!(cross(sub(b, a), sub(c, a))[2] > 0.0);
                long = long.max(len(sub(b, a)));
            }
            assert!(long < 2.0 * h, "longest edge {long}");
            // the hole's corners on it
            for v in 0..m.p.len() / 3 {
                let r = hypot3(m.p[3 * v], m.p[3 * v + 1], 0.0);
                assert!(r > 10.0 - 0.2, "corner at radius {r}");
            }
        }
    }
}
