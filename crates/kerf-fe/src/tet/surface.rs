//! A part's closed surface as triangles: which side of it a point is on (by rays along the lattice's lines), and where
//! a segment crosses it (through a tree of boxes round its triangles).

/// A closed triangle surface (one part, any number of shells), world coordinates in mm.
pub struct Surface {
    pub p: Vec<[f64; 3]>,
    pub t: Vec<[u32; 3]>,
    pub lo: [f64; 3],
    pub hi: [f64; 3],
    tree: Vec<Node>,
    order: Vec<u32>,
}

/// A box of the tree: a leaf holds `count` triangles from `first` in `order`; an inner box (count 0) has its two
/// halves at `first` and `first + 1`.
struct Node {
    lo: [f64; 3],
    hi: [f64; 3],
    first: u32,
    count: u32,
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

/// Whether the point (u, v) is inside the triangle q (its own corners, either way round), counting a point on an edge
/// for exactly one of two triangles that share the edge and lie on the same side of it from the point's view (the
/// rasteriser's top-left rule), so a ray through a shared edge or corner crosses the surface once, not twice or never.
/// Returns its barycentric weights when it is.
#[inline]
fn in_triangle(q: [[f64; 2]; 3], u: f64, v: f64) -> Option<[f64; 3]> {
    let area = (q[1][0] - q[0][0]) * (q[2][1] - q[0][1]) - (q[1][1] - q[0][1]) * (q[2][0] - q[0][0]);
    if area == 0.0 {
        return None;
    }
    // counter-clockwise from here on
    let q = if area > 0.0 { q } else { [q[0], q[2], q[1]] };
    let mut w = [0.0; 3];
    for k in 0..3 {
        let (a, b) = (q[(k + 1) % 3], q[(k + 2) % 3]);
        // the weight of corner k: the signed area of (a, b, point), positive inside, worked out from the edge's lower
        // end whichever way round it is given (so the two triangles on an edge get it to the same bit, opposite signs)
        let e = if (a[0], a[1]) <= (b[0], b[1]) {
            (b[0] - a[0]) * (v - a[1]) - (b[1] - a[1]) * (u - a[0])
        } else {
            -((a[0] - b[0]) * (v - b[1]) - (a[1] - b[1]) * (u - b[0]))
        };
        if e < 0.0 {
            return None;
        }
        if e == 0.0 {
            // on the edge a→b: counted only on a left edge (going down) or a top edge (level, going left)
            let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
            if !(dy < 0.0 || (dy == 0.0 && dx < 0.0)) {
                return None;
            }
        }
        w[k] = e;
    }
    let s = w[0] + w[1] + w[2];
    if s <= 0.0 {
        return None;
    }
    let w = [w[0] / s, w[1] / s, w[2] / s];
    Some(if area > 0.0 { w } else { [w[0], w[2], w[1]] })
}

impl Surface {
    pub fn new(p: Vec<[f64; 3]>, t: Vec<[u32; 3]>) -> Surface {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for tri in &t {
            for &v in tri {
                for a in 0..3 {
                    lo[a] = lo[a].min(p[v as usize][a]);
                    hi[a] = hi[a].max(p[v as usize][a]);
                }
            }
        }
        let mut s = Surface { p, t, lo, hi, tree: Vec::new(), order: Vec::new() };
        s.build();
        s
    }

    fn tri_box(&self, i: u32) -> ([f64; 3], [f64; 3]) {
        let [a, b, c] = self.t[i as usize];
        let (a, b, c) = (self.p[a as usize], self.p[b as usize], self.p[c as usize]);
        let mut lo = a;
        let mut hi = a;
        for q in [b, c] {
            for k in 0..3 {
                lo[k] = lo[k].min(q[k]);
                hi[k] = hi[k].max(q[k]);
            }
        }
        (lo, hi)
    }

    fn build(&mut self) {
        let n = self.t.len();
        self.order = (0..n as u32).collect();
        let centre: Vec<[f64; 3]> = (0..n as u32)
            .map(|i| {
                let (lo, hi) = self.tri_box(i);
                [(lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0, (lo[2] + hi[2]) / 2.0]
            })
            .collect();
        self.tree.clear();
        self.tree.push(Node { lo: [0.0; 3], hi: [0.0; 3], first: 0, count: 0 });
        // (node, first, count) still to make
        let mut todo = vec![(0usize, 0usize, n)];
        while let Some((node, first, count)) = todo.pop() {
            let mut lo = [f64::INFINITY; 3];
            let mut hi = [f64::NEG_INFINITY; 3];
            let mut clo = [f64::INFINITY; 3];
            let mut chi = [f64::NEG_INFINITY; 3];
            for &i in &self.order[first..first + count] {
                let (a, b) = self.tri_box(i);
                for k in 0..3 {
                    lo[k] = lo[k].min(a[k]);
                    hi[k] = hi[k].max(b[k]);
                    clo[k] = clo[k].min(centre[i as usize][k]);
                    chi[k] = chi[k].max(centre[i as usize][k]);
                }
            }
            self.tree[node].lo = lo;
            self.tree[node].hi = hi;
            if count <= 4 {
                self.tree[node].first = first as u32;
                self.tree[node].count = count as u32;
                continue;
            }
            let axis = (0..3).max_by(|&a, &b| (chi[a] - clo[a]).total_cmp(&(chi[b] - clo[b]))).unwrap();
            let half = count / 2;
            self.order[first..first + count].select_nth_unstable_by(half, |&a, &b| centre[a as usize][axis].total_cmp(&centre[b as usize][axis]));
            let left = self.tree.len();
            self.tree.push(Node { lo: [0.0; 3], hi: [0.0; 3], first: 0, count: 0 });
            self.tree.push(Node { lo: [0.0; 3], hi: [0.0; 3], first: 0, count: 0 });
            self.tree[node].first = left as u32;
            self.tree[node].count = 0;
            todo.push((left, first, half));
            todo.push((left + 1, first + half, count - half));
        }
    }

    /// Every crossing of the segment a→b with a triangle: (where along it, 0 at a and 1 at b, the triangle). A
    /// crossing at a shared edge can come twice (once for each triangle), or not at all where both round it away.
    pub fn crossings(&self, a: [f64; 3], b: [f64; 3], out: &mut Vec<(f64, u32)>) {
        out.clear();
        if self.t.is_empty() {
            return;
        }
        let d = sub(b, a);
        let inv = [1.0 / d[0], 1.0 / d[1], 1.0 / d[2]];
        let mut stack = vec![0u32];
        while let Some(n) = stack.pop() {
            let node = &self.tree[n as usize];
            // the segment against the box (slabs)
            let mut t0: f64 = 0.0;
            let mut t1: f64 = 1.0;
            let mut hit = true;
            for k in 0..3 {
                if d[k] == 0.0 {
                    if a[k] < node.lo[k] || a[k] > node.hi[k] {
                        hit = false;
                        break;
                    }
                    continue;
                }
                let (mut ta, mut tb) = ((node.lo[k] - a[k]) * inv[k], (node.hi[k] - a[k]) * inv[k]);
                if ta > tb {
                    std::mem::swap(&mut ta, &mut tb);
                }
                t0 = t0.max(ta);
                t1 = t1.min(tb);
                if t0 > t1 {
                    hit = false;
                    break;
                }
            }
            if !hit {
                continue;
            }
            if node.count == 0 {
                stack.push(node.first);
                stack.push(node.first + 1);
                continue;
            }
            for &i in &self.order[node.first as usize..(node.first + node.count) as usize] {
                let [p0, p1, p2] = self.t[i as usize];
                let (p0, p1, p2) = (self.p[p0 as usize], self.p[p1 as usize], self.p[p2 as usize]);
                let e1 = sub(p1, p0);
                let e2 = sub(p2, p0);
                let pv = cross(d, e2);
                let det = dot(e1, pv);
                if det == 0.0 {
                    continue;
                }
                let tv = sub(a, p0);
                let u = dot(tv, pv) / det;
                if !(0.0..=1.0).contains(&u) {
                    continue;
                }
                let qv = cross(tv, e1);
                let v = dot(d, qv) / det;
                if v < 0.0 || u + v > 1.0 {
                    continue;
                }
                let t = dot(e2, qv) / det;
                if (0.0..=1.0).contains(&t) {
                    out.push((t, i));
                }
            }
        }
    }

    /// The triangle nearest a point (among those `keep` takes), the nearest point on it and the squared distance.
    pub fn closest(&self, q: [f64; 3], keep: &dyn Fn(u32) -> bool) -> Option<(u32, [f64; 3], f64)> {
        if self.t.is_empty() {
            return None;
        }
        let box_d2 = |n: &Node| {
            let mut d = 0.0;
            for k in 0..3 {
                let e = (n.lo[k] - q[k]).max(0.0).max(q[k] - n.hi[k]);
                d += e * e;
            }
            d
        };
        let mut best: Option<(u32, [f64; 3], f64)> = None;
        let mut stack = vec![0u32];
        while let Some(n) = stack.pop() {
            let node = &self.tree[n as usize];
            if best.is_some_and(|b| box_d2(node) >= b.2) {
                continue;
            }
            if node.count == 0 {
                // the nearer half last, so it is looked at first
                let (a, b) = (&self.tree[node.first as usize], &self.tree[node.first as usize + 1]);
                if box_d2(a) < box_d2(b) {
                    stack.push(node.first + 1);
                    stack.push(node.first);
                } else {
                    stack.push(node.first);
                    stack.push(node.first + 1);
                }
                continue;
            }
            for &i in &self.order[node.first as usize..(node.first + node.count) as usize] {
                if !keep(i) {
                    continue;
                }
                let [a, b, c] = self.t[i as usize];
                let x = closest_on_triangle(q, self.p[a as usize], self.p[b as usize], self.p[c as usize]);
                let d = sub(x, q);
                let d2 = dot(d, d);
                if best.is_none_or(|b| d2 < b.2) {
                    best = Some((i, x, d2));
                }
            }
        }
        best
    }

    /// The crossings of lines along axis `a` with the surface: the lines go through the points (o[u] + i·h, o[v] + j·h)
    /// of the other two axes u = a + 1 and v = a + 2 (mod 3), i < n[0], j < n[1]. Returns, for line i + n[0]·j, its
    /// crossings' coordinates along `a`, sorted, as `at[first[l]..first[l + 1]]`.
    pub fn line_crossings(&self, a: usize, o: [f64; 2], h: f64, n: [usize; 2]) -> (Vec<u32>, Vec<f64>) {
        let (u, v) = ((a + 1) % 3, (a + 2) % 3);
        let lines = n[0] * n[1];
        let mut count = vec![0u32; lines + 1];
        let mut found: Vec<(u32, f64)> = Vec::new();
        for tri in &self.t {
            let q = tri.map(|i| self.p[i as usize]);
            let uv = q.map(|p| [p[u], p[v]]);
            let (umin, umax) = (uv[0][0].min(uv[1][0]).min(uv[2][0]), uv[0][0].max(uv[1][0]).max(uv[2][0]));
            let (vmin, vmax) = (uv[0][1].min(uv[1][1]).min(uv[2][1]), uv[0][1].max(uv[1][1]).max(uv[2][1]));
            let i0 = ((umin - o[0]) / h).ceil().max(0.0) as usize;
            let i1 = ((umax - o[0]) / h).floor();
            let j0 = ((vmin - o[1]) / h).ceil().max(0.0) as usize;
            let j1 = ((vmax - o[1]) / h).floor();
            if i1 < 0.0 || j1 < 0.0 {
                continue;
            }
            let i1 = (i1 as usize).min(n[0].saturating_sub(1));
            let j1 = (j1 as usize).min(n[1].saturating_sub(1));
            for j in j0..=j1 {
                for i in i0..=i1 {
                    let (pu, pv) = (o[0] + i as f64 * h, o[1] + j as f64 * h);
                    if let Some(w) = in_triangle(uv, pu, pv) {
                        let at = w[0] * q[0][a] + w[1] * q[1][a] + w[2] * q[2][a];
                        let l = i + n[0] * j;
                        count[l] += 1;
                        found.push((l as u32, at));
                    }
                }
            }
        }
        let mut first = vec![0u32; lines + 1];
        for l in 0..lines {
            first[l + 1] = first[l] + count[l];
        }
        let mut at = vec![0.0; found.len()];
        let mut fill = first.clone();
        for (l, x) in found {
            at[fill[l as usize] as usize] = x;
            fill[l as usize] += 1;
        }
        for l in 0..lines {
            at[first[l] as usize..first[l + 1] as usize].sort_by(|x, y| x.total_cmp(y));
        }
        (first, at)
    }

    /// Whether a point is inside: crossings counted along a ray each way of each axis, the majority of the three axes.
    pub fn inside(&self, p: [f64; 3]) -> bool {
        let mut votes = 0;
        for a in 0..3 {
            let (u, v) = ((a + 1) % 3, (a + 2) % 3);
            let mut below = 0;
            let mut stack = vec![0u32];
            while let Some(n) = stack.pop() {
                let node = &self.tree[n as usize];
                if p[u] < node.lo[u] || p[u] > node.hi[u] || p[v] < node.lo[v] || p[v] > node.hi[v] || node.lo[a] > p[a] {
                    continue;
                }
                if node.count == 0 {
                    stack.push(node.first);
                    stack.push(node.first + 1);
                    continue;
                }
                for &i in &self.order[node.first as usize..(node.first + node.count) as usize] {
                    let q = self.t[i as usize].map(|k| self.p[k as usize]);
                    if let Some(w) = in_triangle(q.map(|x| [x[u], x[v]]), p[u], p[v]) {
                        if w[0] * q[0][a] + w[1] * q[1][a] + w[2] * q[2][a] < p[a] {
                            below += 1;
                        }
                    }
                }
            }
            if below % 2 == 1 {
                votes += 1;
            }
        }
        votes >= 2
    }

    /// The enclosed volume (divergence theorem), positive when the triangles face out.
    pub fn volume(&self) -> f64 {
        let mut v = 0.0;
        for tri in &self.t {
            let [a, b, c] = tri.map(|i| self.p[i as usize]);
            v += dot(a, cross(b, c));
        }
        v / 6.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_edges_count_once() {
        // two triangles sharing the diagonal of a square, from both windings: a point on the diagonal is in one
        let a = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0]];
        let b = [[0.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
        for p in [[0.5, 0.5], [0.25, 0.25], [0.0, 0.0], [1.0, 1.0], [0.5, 0.0], [0.0, 0.5]] {
            let n = [a, b, [a[0], a[2], a[1]], [b[0], b[2], b[1]]].iter().filter(|q| in_triangle(**q, p[0], p[1]).is_some()).count();
            // each winding once: 2 of the 4 (a and b, and again reversed), for points inside the square's closure
            // that lie on the shared diagonal or within; corners and outer edges may count 0 or 2 (outer edges have no
            // partner here)
            if p == [0.5, 0.5] || p == [0.25, 0.25] {
                assert_eq!(n, 2, "{p:?}");
            }
        }
    }
}

/// The point of triangle abc nearest p (Ericson, Real-Time Collision Detection, 5.1.5).
pub fn closest_on_triangle(p: [f64; 3], a: [f64; 3], b: [f64; 3], c: [f64; 3]) -> [f64; 3] {
    let (ab, ac, ap) = (sub(b, a), sub(c, a), sub(p, a));
    let (d1, d2) = (dot(ab, ap), dot(ac, ap));
    if d1 <= 0.0 && d2 <= 0.0 {
        return a;
    }
    let bp = sub(p, b);
    let (d3, d4) = (dot(ab, bp), dot(ac, bp));
    if d3 >= 0.0 && d4 <= d3 {
        return b;
    }
    let vc = d1 * d4 - d3 * d2;
    if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
        let v = d1 / (d1 - d3);
        return [a[0] + v * ab[0], a[1] + v * ab[1], a[2] + v * ab[2]];
    }
    let cp = sub(p, c);
    let (d5, d6) = (dot(ab, cp), dot(ac, cp));
    if d6 >= 0.0 && d5 <= d6 {
        return c;
    }
    let vb = d5 * d2 - d1 * d6;
    if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
        let w = d2 / (d2 - d6);
        return [a[0] + w * ac[0], a[1] + w * ac[1], a[2] + w * ac[2]];
    }
    let va = d3 * d6 - d5 * d4;
    if va <= 0.0 && (d4 - d3) >= 0.0 && (d5 - d6) >= 0.0 {
        let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        return [b[0] + w * (c[0] - b[0]), b[1] + w * (c[1] - b[1]), b[2] + w * (c[2] - b[2])];
    }
    let denom = 1.0 / (va + vb + vc);
    let (v, w) = (vb * denom, vc * denom);
    [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w]
}
