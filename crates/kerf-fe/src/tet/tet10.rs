//! Quadratic tetrahedra (ten nodes: the four corners, then the middles of edges 01, 12, 02, 03, 13, 23), straight-
//! sided, isotropic: their stiffness applied without forming it (each element's stress is linear, so its forces sum
//! in closed form), the stiffness's diagonal, and the stresses at the nodes.

use super::fx::{map, FxMap};

use super::par;
use super::stuff::{TetMesh, NONE};
use crate::pool::Out;

/// The edges of a tetrahedron, in the order of their middle nodes 4..10.
pub const EDGES: [(usize, usize); 6] = [(0, 1), (1, 2), (0, 2), (0, 3), (1, 3), (2, 3)];

/// Per corner: its three edges' middle nodes, each with the edge's other end.
pub const CORNER_EDGES: [[(usize, usize); 3]; 4] = [[(4, 1), (6, 2), (7, 3)], [(4, 0), (5, 2), (8, 3)], [(5, 1), (6, 0), (9, 3)], [(7, 0), (8, 1), (9, 2)]];

/// A stress (xx, yy, zz, xy, yz, zx) times a vector.
#[inline]
fn sym_dot(s: &[f64; 6], g: &[f64; 3]) -> [f64; 3] {
    [s[0] * g[0] + s[3] * g[1] + s[5] * g[2], s[3] * g[0] + s[1] * g[1] + s[4] * g[2], s[5] * g[0] + s[4] * g[1] + s[2] * g[2]]
}

/// The four-point rule (exact for the products of two linear functions): each point's barycentric coordinates.
const GA: f64 = 0.585_410_196_624_968_5;
const GB: f64 = 0.138_196_601_125_010_5;
pub const GAUSS: [[f64; 4]; 4] = [[GA, GB, GB, GB], [GB, GA, GB, GB], [GB, GB, GA, GB], [GB, GB, GB, GA]];

/// The five-point rule exact for cubics (Keast's; its middle point's weight below nothing): each point's barycentric
/// coordinates and its share of the volume.
const C6: f64 = 1.0 / 6.0;
const CUBIC: [([f64; 4], f64); 5] = [
    ([0.25, 0.25, 0.25, 0.25], -0.8),
    ([0.5, C6, C6, C6], 0.45),
    ([C6, 0.5, C6, C6], 0.45),
    ([C6, C6, 0.5, C6], 0.45),
    ([C6, C6, C6, 0.5], 0.45),
];

/// A straight element's consistent mass, ∫NᵢNⱼ dV over V/420 (corners, then the middles of edges 01, 12, 02, 03, 13,
/// 23): a corner with itself 6, with another corner 1, with the middle of an edge it ends −4 and of one it does not −6;
/// a middle with itself 32, with one of an edge it shares a corner with 16, with that of the opposite edge 8. Each
/// row sums to the shape's own integral: −1/20 a corner, 1/5 a middle.
pub const MASS: [[f64; 10]; 10] = [
    [6.0, 1.0, 1.0, 1.0, -4.0, -6.0, -4.0, -4.0, -6.0, -6.0],
    [1.0, 6.0, 1.0, 1.0, -4.0, -4.0, -6.0, -6.0, -4.0, -6.0],
    [1.0, 1.0, 6.0, 1.0, -6.0, -4.0, -4.0, -6.0, -6.0, -4.0],
    [1.0, 1.0, 1.0, 6.0, -6.0, -6.0, -6.0, -4.0, -4.0, -4.0],
    [-4.0, -4.0, -6.0, -6.0, 32.0, 16.0, 16.0, 16.0, 16.0, 8.0],
    [-6.0, -4.0, -4.0, -6.0, 16.0, 32.0, 16.0, 8.0, 16.0, 16.0],
    [-4.0, -6.0, -4.0, -6.0, 16.0, 16.0, 32.0, 16.0, 8.0, 16.0],
    [-4.0, -6.0, -6.0, -4.0, 16.0, 8.0, 16.0, 32.0, 16.0, 16.0],
    [-6.0, -4.0, -6.0, -4.0, 16.0, 16.0, 8.0, 16.0, 32.0, 16.0],
    [-6.0, -6.0, -4.0, -4.0, 8.0, 16.0, 16.0, 16.0, 16.0, 32.0],
];

/// A mesh of quadratic tetrahedra.
#[derive(Clone)]
pub struct Tet10 {
    /// node positions: the corner mesh's nodes first, then the edges' middles
    pub x: Vec<[f64; 3]>,
    /// how many corner nodes (the linear mesh's nodes, numbered first)
    pub corners: usize,
    /// ten nodes per element
    pub el: Vec<[u32; 10]>,
    /// per element: the gradients of its four barycentric coordinates and its volume
    pub grad: Vec<[[f64; 3]; 4]>,
    pub vol: Vec<f64>,
    /// per element: Young's modulus (MPa) and Poisson's ratio
    pub e: Vec<f64>,
    pub nu: Vec<f64>,
    /// per element: its Lamé constants λ and μ (from E and ν)
    pub lm: Vec<(f64, f64)>,
    /// per node: the surface triangle it is on (a middle node: of a boundary edge whose ends are on the same
    /// triangle, or NONE)
    pub tri: Vec<u32>,
    /// the boundary faces: six nodes each (corners a, b, c then the middles of ab, bc, ca), facing out
    pub faces: Vec<[u32; 6]>,
    /// the elements in slabs across the mesh's longest side, slab s being el[slabs[s]..slabs[s + 1]]: each slab
    /// wider than two elements, so no node is in two slabs of the same parity and those run on threads at once
    pub slabs: Vec<u32>,
    /// per middle node (node corners + i): its edge's ends, the lower first
    pub ends: Vec<(u32, u32)>,
    /// a movement the mesh is made with (3 a node): its elements' stresses come from the movement less it, so it is
    /// where the parts would sit unstressed (a tightened bolt drawn as long as it is once stretched, its head side made
    /// nearer its thread: shrink); none while empty
    pub misfit: Vec<f64>,
    /// per element: its free strain at its four corners, the same every way (linear through it: a thermal expansion
    /// α·(T − T₀), set_warm); its stresses come from its strain less it. None while empty
    pub warm: Vec<[f64; 4]>,
    /// per corner node: how far it was moved off the smooth face it was laid on, out to the part's volume
    /// (smooth::secant); empty while none was
    pub moved: Vec<[f64; 3]>,
}

#[inline]
fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

/// The gradients of a straight tetrahedron's barycentric coordinates, and its volume.
pub fn gradients(p: [[f64; 3]; 4]) -> ([[f64; 3]; 4], f64) {
    let (a, b, c) = (sub(p[1], p[0]), sub(p[2], p[0]), sub(p[3], p[0]));
    // J has columns a, b, c; the rows of its inverse are the gradients of L1, L2, L3
    let det = a[0] * (b[1] * c[2] - b[2] * c[1]) - b[0] * (a[1] * c[2] - a[2] * c[1]) + c[0] * (a[1] * b[2] - a[2] * b[1]);
    let inv = 1.0 / det;
    let r1 = [(b[1] * c[2] - b[2] * c[1]) * inv, (b[2] * c[0] - b[0] * c[2]) * inv, (b[0] * c[1] - b[1] * c[0]) * inv];
    let r2 = [(c[1] * a[2] - c[2] * a[1]) * inv, (c[2] * a[0] - c[0] * a[2]) * inv, (c[0] * a[1] - c[1] * a[0]) * inv];
    let r3 = [(a[1] * b[2] - a[2] * b[1]) * inv, (a[2] * b[0] - a[0] * b[2]) * inv, (a[0] * b[1] - a[1] * b[0]) * inv];
    let r0 = [-(r1[0] + r2[0] + r3[0]), -(r1[1] + r2[1] + r3[1]), -(r1[2] + r2[2] + r3[2])];
    ([r0, r1, r2, r3], det / 6.0)
}

/// The gradients of the ten shape functions at barycentric point l.
#[inline]
pub fn shape_grads(g: &[[f64; 3]; 4], l: [f64; 4]) -> [[f64; 3]; 10] {
    let mut d = [[0.0; 3]; 10];
    for i in 0..4 {
        let s = 4.0 * l[i] - 1.0;
        d[i] = [s * g[i][0], s * g[i][1], s * g[i][2]];
    }
    for (m, &(i, j)) in EDGES.iter().enumerate() {
        for a in 0..3 {
            d[4 + m][a] = 4.0 * (l[i] * g[j][a] + l[j] * g[i][a]);
        }
    }
    d
}

/// The ten shape functions' values at barycentric point l.
#[inline]
pub fn shapes(l: [f64; 4]) -> [f64; 10] {
    let mut n = [0.0; 10];
    for i in 0..4 {
        n[i] = l[i] * (2.0 * l[i] - 1.0);
    }
    for (m, &(i, j)) in EDGES.iter().enumerate() {
        n[4 + m] = 4.0 * l[i] * l[j];
    }
    n
}

/// Lamé's constants (λ, μ).
#[inline]
pub fn lame(e: f64, nu: f64) -> (f64, f64) {
    (e * nu / ((1.0 + nu) * (1.0 - 2.0 * nu)), e / (2.0 * (1.0 + nu)))
}

/// Stress (xx, yy, zz, xy, yz, zx) from the displacement gradient's parts at a point.
#[inline]
fn stress_of(d: &[[f64; 3]; 10], u: &[[f64; 3]; 10], lam: f64, mu: f64) -> [f64; 6] {
    // ∂u_i/∂x_j
    let mut gu = [[0.0; 3]; 3];
    for n in 0..10 {
        for i in 0..3 {
            for j in 0..3 {
                gu[i][j] += u[n][i] * d[n][j];
            }
        }
    }
    let tr = gu[0][0] + gu[1][1] + gu[2][2];
    [
        lam * tr + 2.0 * mu * gu[0][0],
        lam * tr + 2.0 * mu * gu[1][1],
        lam * tr + 2.0 * mu * gu[2][2],
        mu * (gu[0][1] + gu[1][0]),
        mu * (gu[1][2] + gu[2][1]),
        mu * (gu[2][0] + gu[0][2]),
    ]
}

impl Tet10 {
    /// The quadratic mesh on a corner mesh's tetrahedra, with each element's modulus and Poisson's ratio.
    pub fn new(m: &TetMesh, e: Vec<f64>, nu: Vec<f64>) -> Tet10 {
        let corners = m.nodes.len();
        // the elements in slabs, near ones together in each, and the middle nodes numbered as they are met in that
        // order: what a product of the stiffness reads and adds to is then close by in memory
        let (order, slabs) = slabs_of(&m.nodes, &m.tets);
        let e: Vec<f64> = order.iter().map(|&k| e[k as usize]).collect();
        let nu: Vec<f64> = order.iter().map(|&k| nu[k as usize]).collect();
        let tets: Vec<[u32; 4]> = order.iter().map(|&k| m.tets[k as usize]).collect();
        let (el, ends) = middles(corners, &tets);
        let mut x = m.nodes.clone();
        x.extend(ends.iter().map(|&(a, b)| {
            let (pa, pb) = (m.nodes[a as usize], m.nodes[b as usize]);
            [(pa[0] + pb[0]) / 2.0, (pa[1] + pb[1]) / 2.0, (pa[2] + pb[2]) / 2.0]
        }));
        let mut tri = m.tri.clone();
        tri.resize(x.len(), NONE);
        let mut grad = vec![[[0.0; 3]; 4]; el.len()];
        let mut vol = vec![0.0; el.len()];
        {
            let vo = Out(vol.as_mut_ptr());
            par::chunks(&mut grad, &|o, c| {
                for (i, g) in c.iter_mut().enumerate() {
                    let q = &el[o + i];
                    let (gq, v) = gradients([x[q[0] as usize], x[q[1] as usize], x[q[2] as usize], x[q[3] as usize]]);
                    *g = gq;
                    // SAFETY: element o + i's volume is this chunk's own
                    unsafe { *vo.at().add(o + i) = v };
                }
            });
        }
        // the boundary: faces of one element only, turned to face out
        let mut faces = Vec::new();
        for kf in boundary(&el) {
            let (k, f) = (kf / 4, kf % 4);
            let q = &el[k];
            // the face opposite corner f; out of the element is away from corner f
            let (mut i, mut j, l) = ((f + 1) % 4, (f + 2) % 4, (f + 3) % 4);
            let (pa, pb, pc, pf) = (x[q[i] as usize], x[q[j] as usize], x[q[l] as usize], x[q[f] as usize]);
            let nrm = cross(sub(pb, pa), sub(pc, pa));
            let out = sub(pa, pf);
            if nrm[0] * out[0] + nrm[1] * out[1] + nrm[2] * out[2] < 0.0 {
                std::mem::swap(&mut i, &mut j);
            }
            // an edge's middle: the element's own, from its two corners' places in it
            let m = |u: usize, v: usize| q[4 + EDGES.iter().position(|&e| e == (u.min(v), u.max(v))).unwrap()];
            faces.push([q[i], q[j], q[l], m(i, j), m(j, l), m(l, i)]);
        }
        // a boundary edge's middle is on the surface where its ends are on the same triangle
        for f in &faces {
            for (u, v, w) in [(f[0], f[1], f[3]), (f[1], f[2], f[4]), (f[2], f[0], f[5])] {
                let (tu, tv) = (tri[u as usize], tri[v as usize]);
                if tu != NONE && tu == tv {
                    tri[w as usize] = tu;
                }
            }
        }
        let lm = e.iter().zip(&nu).map(|(&e, &nu)| lame(e, nu)).collect();
        Tet10 { x, corners, el, grad, vol, e, nu, lm, tri, faces, slabs, ends, misfit: Vec::new(), warm: Vec::new(), moved: Vec::new() }
    }

    /// f(k) for every element k, slab by slab: the slabs of one parity at once on the threads, then the other's. f may
    /// add into its element's nodes' entries of shared vectors (through raw pointers): no two elements of slabs run
    /// at once share a node, and each node takes its elements' shares in the same order on any number of threads.
    pub fn each_slab(&self, f: &(dyn Fn(usize) + Sync)) {
        // f kept a call of its own, made element by element (see par::ranges)
        let f = std::hint::black_box(f);
        let ns = self.slabs.len() - 1;
        let p = par::pieces();
        for parity in 0..2 {
            // the slabs of this parity in turn to the threads as they come for one (no two share a node, so which
            // thread runs a slab changes nothing)
            let work = |j: usize| {
                let s = parity + 2 * j;
                for k in self.slabs[s] as usize..self.slabs[s + 1] as usize {
                    f(k);
                }
            };
            if p > 1 && ns > 2 {
                par::in_turn(p, (ns - parity).div_ceil(2), &work);
            } else {
                // one piece: every slab of this parity, in the same order of slabs
                let mut s = parity;
                while s < ns {
                    for k in self.slabs[s] as usize..self.slabs[s + 1] as usize {
                        f(k);
                    }
                    s += 2;
                }
            }
        }
    }

    pub fn nodes(&self) -> usize {
        self.x.len()
    }

    /// The parts' meshes as one (heat through parts that touch: heat_parts.rs): every part's corners first, in turn,
    /// then every part's middle nodes; the elements and boundary faces in turn, each part's slabs after the one
    /// before's (no two parts share a node, so the slabs' parities still keep the threads apart). And per node over all
    /// the parts' nodes in turn, its number in the whole.
    pub fn join(parts: &[&Tet10]) -> (Tet10, Vec<u32>) {
        let corners: usize = parts.iter().map(|t| t.corners).sum();
        let nn: usize = parts.iter().map(|t| t.nodes()).sum();
        let mut perm = Vec::with_capacity(nn);
        let (mut c0, mut m0) = (0usize, corners);
        for t in parts {
            perm.extend((0..t.nodes()).map(|v| if v < t.corners { (c0 + v) as u32 } else { (m0 + v - t.corners) as u32 }));
            c0 += t.corners;
            m0 += t.nodes() - t.corners;
        }
        let ne: usize = parts.iter().map(|t| t.el.len()).sum();
        let mut x = vec![[0.0; 3]; nn];
        let (mut el, mut grad, mut vol) = (Vec::with_capacity(ne), Vec::with_capacity(ne), Vec::with_capacity(ne));
        let (mut e, mut nu, mut lm) = (Vec::with_capacity(ne), Vec::with_capacity(ne), Vec::with_capacity(ne));
        let (mut faces, mut slabs, mut ends) = (Vec::new(), vec![0u32], vec![(0u32, 0u32); nn - corners]);
        let mut o = 0usize;
        for t in parts {
            let p = &perm[o..o + t.nodes()];
            for (v, &q) in p.iter().enumerate() {
                x[q as usize] = t.x[v];
            }
            let base = el.len() as u32;
            el.extend(t.el.iter().map(|q| q.map(|v| p[v as usize])));
            grad.extend_from_slice(&t.grad);
            vol.extend_from_slice(&t.vol);
            e.extend_from_slice(&t.e);
            nu.extend_from_slice(&t.nu);
            lm.extend_from_slice(&t.lm);
            faces.extend(t.faces.iter().map(|f| f.map(|v| p[v as usize])));
            slabs.extend(t.slabs[1..].iter().map(|&s| s + base));
            for (m, &(a, b)) in t.ends.iter().enumerate() {
                ends[p[t.corners + m] as usize - corners] = (p[a as usize], p[b as usize]);
            }
            o += t.nodes();
        }
        let tri = vec![NONE; nn];
        (Tet10 { x, corners, el, grad, vol, e, nu, lm, tri, faces, slabs, ends, misfit: Vec::new(), warm: Vec::new(), moved: Vec::new() }, perm)
    }

    /// y = K·u (3 numbers a node), for every element.
    pub fn apply(&self, u: &[f64], y: &mut [f64]) {
        par::chunks(y, &|_, c| c.fill(0.0));
        let yo = Out(y.as_mut_ptr());
        self.each_slab(&|k| {
            let f = self.element_forces(k, u);
            let q = &self.el[k];
            for n in 0..10 {
                let b = 3 * q[n] as usize;
                // SAFETY: inside y; no other element run at once has this node (each_slab)
                unsafe {
                    *yo.at().add(b) += f[n][0];
                    *yo.at().add(b + 1) += f[n][1];
                    *yo.at().add(b + 2) += f[n][2];
                }
            }
        });
    }

    /// Element k's nodal forces K_e·u_e, in closed form. A quadratic element's displacement gradient is linear, so
    /// its stress is σ = Σ λ_m·σ_m (σ_m the stress at corner m); with ∫λ_i·λ_j dV = V·(1 + δ_ij)/20 the forces come
    /// to (V/20)·(4σ_n − Σσ)·g_n at corner n and (V/5)·(σ_i·g_j + σ_j·g_i + Σσ·(g_i + g_j)) at the middle of edge ij
    /// (g: the gradients of the barycentric coordinates): what the four-point rule sums, in a third of the work.
    #[inline]
    pub fn element_forces(&self, k: usize, u: &[f64]) -> [[f64; 3]; 10] {
        let q = &self.el[k];
        let g = &self.grad[k];
        let mut ue = [[0.0; 3]; 10];
        for n in 0..10 {
            let b = 3 * q[n] as usize;
            ue[n] = [u[b], u[b + 1], u[b + 2]];
        }
        let (lam, mu) = self.lm[k];
        // Σ u_i ⊗ g_i over the corners
        let mut s = [[0.0; 3]; 3];
        for i in 0..4 {
            for a in 0..3 {
                for b in 0..3 {
                    s[a][b] += ue[i][a] * g[i][b];
                }
            }
        }
        // the stress at each corner m, from the displacement gradient there: 4·(u_m ⊗ g_m + Σ u_e ⊗ g_o) − Σ u_i ⊗ g_i,
        // over m's edges e (o: the edge's other end)
        let mut sig = [[0.0; 6]; 4];
        let mut tot = [0.0; 6];
        for m in 0..4 {
            let mut h = [[0.0; 3]; 3];
            for a in 0..3 {
                for b in 0..3 {
                    h[a][b] = ue[m][a] * g[m][b];
                }
            }
            for &(e, o) in &CORNER_EDGES[m] {
                for a in 0..3 {
                    for b in 0..3 {
                        h[a][b] += ue[e][a] * g[o][b];
                    }
                }
            }
            for a in 0..3 {
                for b in 0..3 {
                    h[a][b] = 4.0 * h[a][b] - s[a][b];
                }
            }
            let tr = h[0][0] + h[1][1] + h[2][2];
            sig[m] = [
                lam * tr + 2.0 * mu * h[0][0],
                lam * tr + 2.0 * mu * h[1][1],
                lam * tr + 2.0 * mu * h[2][2],
                mu * (h[0][1] + h[1][0]),
                mu * (h[1][2] + h[2][1]),
                mu * (h[2][0] + h[0][2]),
            ];
            for c in 0..6 {
                tot[c] += sig[m][c];
            }
        }
        self.forces_of(k, &sig, &tot)
    }

    /// Element k's nodal forces ∫Bᵀ·σ dV for a stress linear through it, σ = Σ λ_m·σ_m (sig: σ_m at its corners; tot:
    /// their sum), in closed form (element_forces).
    #[inline]
    fn forces_of(&self, k: usize, sig: &[[f64; 6]; 4], tot: &[f64; 6]) -> [[f64; 3]; 10] {
        let g = &self.grad[k];
        let w = self.vol[k] / 20.0;
        let mut f = [[0.0; 3]; 10];
        for n in 0..4 {
            let t = [0, 1, 2, 3, 4, 5].map(|c| 4.0 * sig[n][c] - tot[c]);
            f[n] = sym_dot(&t, &g[n]).map(|v| w * v);
        }
        // at the middle of edge ij: (σ_i + Σσ)·g_j + (σ_j + Σσ)·g_i
        let plus = [0, 1, 2, 3].map(|m| [0, 1, 2, 3, 4, 5].map(|c| sig[m][c] + tot[c]));
        for (e, &(i, j)) in EDGES.iter().enumerate() {
            let (a, b) = (sym_dot(&plus[i], &g[j]), sym_dot(&plus[j], &g[i]));
            f[4 + e] = [0, 1, 2].map(|d| 4.0 * w * (a[d] + b[d]));
        }
        f
    }

    /// The stiffness's diagonal.
    pub fn diagonal(&self) -> Vec<f64> {
        let mut dg = vec![0.0; 3 * self.nodes()];
        let dgo = Out(dg.as_mut_ptr());
        self.each_slab(&|k| {
            let q = &self.el[k];
            let (lam, mu) = self.lm[k];
            let w = self.vol[k] / 4.0;
            for l in GAUSS {
                let d = shape_grads(&self.grad[k], l);
                for n in 0..10 {
                    let g = d[n];
                    let (gx, gy, gz) = (g[0] * g[0], g[1] * g[1], g[2] * g[2]);
                    let b = 3 * q[n] as usize;
                    // SAFETY: as in apply
                    unsafe {
                        *dgo.at().add(b) += w * ((lam + 2.0 * mu) * gx + mu * (gy + gz));
                        *dgo.at().add(b + 1) += w * ((lam + 2.0 * mu) * gy + mu * (gx + gz));
                        *dgo.at().add(b + 2) += w * ((lam + 2.0 * mu) * gz + mu * (gx + gy));
                    }
                }
            }
        });
        dg
    }

    /// y = M·x (3 numbers a node, every element): the consistent mass of elements of density rho (t/mm³, one an
    /// element), ∫ρ·NᵢNⱼ dV, which for a straight element is ρV/420 times MASS on each axis.
    pub fn mass_apply(&self, rho: &[f64], x: &[f64], y: &mut [f64]) {
        par::chunks(y, &|_, c| c.fill(0.0));
        let yo = Out(y.as_mut_ptr());
        self.each_slab(&|k| {
            let q = &self.el[k];
            let mut xe = [[0.0; 3]; 10];
            for n in 0..10 {
                let b = 3 * q[n] as usize;
                xe[n] = [x[b], x[b + 1], x[b + 2]];
            }
            let w = rho[k] * self.vol[k] / 420.0;
            for i in 0..10 {
                let mut f = [0.0; 3];
                for j in 0..10 {
                    let c = MASS[i][j];
                    f[0] += c * xe[j][0];
                    f[1] += c * xe[j][1];
                    f[2] += c * xe[j][2];
                }
                let b = 3 * q[i] as usize;
                // SAFETY: inside y; no other element run at once has this node (each_slab)
                unsafe {
                    *yo.at().add(b) += w * f[0];
                    *yo.at().add(b + 1) += w * f[1];
                    *yo.at().add(b + 2) += w * f[2];
                }
            }
        });
    }

    /// M's diagonal for elements of densities rho (t/mm³), 3 a node: 6/420 of an element's mass at each of its
    /// corners, 32/420 at each of its middles.
    pub fn mass_diagonal(&self, rho: &[f64]) -> Vec<f64> {
        let mut d = vec![0.0; 3 * self.nodes()];
        for (k, q) in self.el.iter().enumerate() {
            let w = rho[k] * self.vol[k] / 420.0;
            for (i, &v) in q.iter().enumerate() {
                let c = MASS[i][i] * w;
                let b = 3 * v as usize;
                d[b] += c;
                d[b + 1] += c;
                d[b + 2] += c;
            }
        }
        d
    }

    /// Each element's stress at its four corners (xx, yy, zz, xy, yz, zx), from the movements u less the misfit: a
    /// straight element's stress is linear, σ = Σ λ_m·σ_m, so these four give it everywhere in it.
    pub fn corner_stresses(&self, u: &[f64]) -> Vec<[[f64; 6]; 4]> {
        let mut out = vec![[[0.0; 6]; 4]; self.el.len()];
        let corners: [[f64; 4]; 4] = [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]];
        par::chunks(&mut out, &|o, c| {
            for (i, v) in c.iter_mut().enumerate() {
                for m in 0..4 {
                    v[m] = self.stress_at(o + i, corners[m], u);
                }
            }
        });
        out
    }

    /// y = K_G·x (3 numbers a node, every element): the geometric stiffness of the stresses sig (corner_stresses),
    /// ∫ ∇Nᵢ·σ·∇Nⱼ dV on each axis: what the stress the loads leave adds to the stiffness of a movement x on top of
    /// them (compression takes from it, tension adds). The integrand is cubic (σ, ∇Nᵢ and ∇Nⱼ linear), which the
    /// five-point rule sums exactly.
    pub fn geometric_apply(&self, sig: &[[[f64; 6]; 4]], x: &[f64], y: &mut [f64]) {
        par::chunks(y, &|_, c| c.fill(0.0));
        let yo = Out(y.as_mut_ptr());
        self.each_slab(&|k| {
            let q = &self.el[k];
            let mut xe = [[0.0; 3]; 10];
            for n in 0..10 {
                let b = 3 * q[n] as usize;
                xe[n] = [x[b], x[b + 1], x[b + 2]];
            }
            let s = &sig[k];
            let mut f = [[0.0; 3]; 10];
            for &(l, wt) in &CUBIC {
                let d = shape_grads(&self.grad[k], l);
                let mut sl = [0.0; 6];
                for m in 0..4 {
                    for c in 0..6 {
                        sl[c] += l[m] * s[m][c];
                    }
                }
                // ∇ of each axis's movement, then the stress times it
                let mut gx = [[0.0; 3]; 3];
                for n in 0..10 {
                    for a in 0..3 {
                        for j in 0..3 {
                            gx[a][j] += xe[n][a] * d[n][j];
                        }
                    }
                }
                let sg = [sym_dot(&sl, &gx[0]), sym_dot(&sl, &gx[1]), sym_dot(&sl, &gx[2])];
                let w = wt * self.vol[k];
                for n in 0..10 {
                    for a in 0..3 {
                        f[n][a] += w * (d[n][0] * sg[a][0] + d[n][1] * sg[a][1] + d[n][2] * sg[a][2]);
                    }
                }
            }
            for n in 0..10 {
                let b = 3 * q[n] as usize;
                // SAFETY: as in mass_apply
                unsafe {
                    *yo.at().add(b) += f[n][0];
                    *yo.at().add(b + 1) += f[n][1];
                    *yo.at().add(b + 2) += f[n][2];
                }
            }
        });
    }

    /// Each element's geometric stiffness for its corner stresses sig (corner_stresses): one 10 × 10 matrix G for
    /// all three axes, ∫ ∇N_n·σ·∇N_m dV by the rule exact for cubics, kept as its 45 entries off the diagonal (the
    /// upper triangle row by row, in 4-byte numbers): its rows add up to nothing (the shapes' gradients do), so the
    /// diagonal is the rest of its row, and geometric_apply_blocks works on the differences of the movements, which
    /// keeps a part moving bodily free of K_G exactly however the entries round. Kept, it makes K_G·x for a fifth of
    /// what working it out each time costs.
    pub fn geometric_blocks(&self, sig: &[[[f64; 6]; 4]]) -> Vec<[f32; 45]> {
        let mut out = vec![[0.0f32; 45]; self.el.len()];
        par::chunks(&mut out, &|o, c| {
            for (i, g) in c.iter_mut().enumerate() {
                let k = o + i;
                let s = &sig[k];
                let mut a = [0.0f64; 45];
                for &(l, wt) in &CUBIC {
                    let d = shape_grads(&self.grad[k], l);
                    let mut sl = [0.0; 6];
                    for m in 0..4 {
                        for c in 0..6 {
                            sl[c] += l[m] * s[m][c];
                        }
                    }
                    let w = wt * self.vol[k];
                    let sd: [[f64; 3]; 10] = std::array::from_fn(|m| sym_dot(&sl, &d[m]));
                    let mut p = 0;
                    for n in 0..10 {
                        for m in n + 1..10 {
                            a[p] += w * (d[n][0] * sd[m][0] + d[n][1] * sd[m][1] + d[n][2] * sd[m][2]);
                            p += 1;
                        }
                    }
                }
                for p in 0..45 {
                    g[p] = a[p] as f32;
                }
            }
        });
        out
    }

    /// y = K_G·x from the elements' geometric_blocks: G·x_e = Σ_m G_nm·(x_m − x_n) at each node n of each.
    pub fn geometric_apply_blocks(&self, g: &[[f32; 45]], x: &[f64], y: &mut [f64]) {
        par::chunks(y, &|_, c| c.fill(0.0));
        let yo = Out(y.as_mut_ptr());
        self.each_slab(&|k| {
            let q = &self.el[k];
            let mut xe = [[0.0; 3]; 10];
            for n in 0..10 {
                let b = 3 * q[n] as usize;
                xe[n] = [x[b], x[b + 1], x[b + 2]];
            }
            let a = &g[k];
            let mut f = [[0.0; 3]; 10];
            let mut p = 0;
            for n in 0..10 {
                for m in n + 1..10 {
                    let v = a[p] as f64;
                    p += 1;
                    for c in 0..3 {
                        let d = v * (xe[m][c] - xe[n][c]);
                        f[n][c] += d;
                        f[m][c] -= d;
                    }
                }
            }
            for n in 0..10 {
                let b = 3 * q[n] as usize;
                // SAFETY: as in mass_apply
                unsafe {
                    *yo.at().add(b) += f[n][0];
                    *yo.at().add(b + 1) += f[n][1];
                    *yo.at().add(b + 2) += f[n][2];
                }
            }
        });
    }

    /// Each element's stress (xx, yy, zz, xy, yz, zx) at barycentric point l: from the movements u, less the misfit and
    /// the free strain (warm).
    pub fn stress_at(&self, k: usize, l: [f64; 4], u: &[f64]) -> [f64; 6] {
        let q = &self.el[k];
        let mut ue = [[0.0; 3]; 10];
        for n in 0..10 {
            let b = 3 * q[n] as usize;
            ue[n] = [u[b], u[b + 1], u[b + 2]];
            if !self.misfit.is_empty() {
                for d in 0..3 {
                    ue[n][d] -= self.misfit[b + d];
                }
            }
        }
        let (lam, mu) = self.lm[k];
        let mut s = stress_of(&shape_grads(&self.grad[k], l), &ue, lam, mu);
        if !self.warm.is_empty() {
            // less what the free strain would make were it held: (3λ + 2μ)·ε₀ on each axis
            let w = &self.warm[k];
            let held = (3.0 * lam + 2.0 * mu) * (l[0] * w[0] + l[1] * w[1] + l[2] * w[2] + l[3] * w[3]);
            for v in &mut s[..3] {
                *v -= held;
            }
        }
        s
    }

    /// Shrinks the length where (x − c)·a lies between t0 and t1 (a unit) by delta, mm, as a tightened bolt's free length
    /// is shorter than the grip it is stretched across: the misfit moves everything before t0 (its head side) delta
    /// along a, nothing past t1 (its thread side), and between them in proportion. The misfit is a movement the elements
    /// can make (each one's strain from it is one its own shapes give), so it leaves no stress of its own anywhere: what
    /// the part carries is exactly that of the part drawn delta short and pulled to where its ties hold it (its head
    /// pulled delta off what it bears on), however the mesh crosses t0 and t1, which only shape how its movement
    /// between them shows. Nothing (delta 0) takes it off.
    pub fn set_shrink(&mut self, c: [f64; 3], a: [f64; 3], t0: f64, t1: f64, delta: f64) {
        self.misfit.clear();
        if delta == 0.0 || !(t1 >= t0) {
            return;
        }
        self.misfit.resize(3 * self.x.len(), 0.0);
        for (n, p) in self.x.iter().enumerate() {
            let t = (p[0] - c[0]) * a[0] + (p[1] - c[1]) * a[1] + (p[2] - c[2]) * a[2];
            let r = if t <= t0 { 1.0 } else if t >= t1 { 0.0 } else { (t1 - t) / (t1 - t0) };
            for d in 0..3 {
                self.misfit[3 * n + d] = delta * r * a[d];
            }
        }
    }

    /// What the misfit puts on the nodes, added into b (3 a node): K·misfit, the forces that hold the part where it is
    /// drawn with its misfit in it (the stress its elements make from the movement less it, ∫Bᵀ·C·ε(misfit) dV).
    pub fn shrink_load(&self, b: &mut [f64]) {
        if self.misfit.is_empty() {
            return;
        }
        let mut y = vec![0.0; self.misfit.len()];
        self.apply(&self.misfit, &mut y);
        for (bi, yi) in b.iter_mut().zip(&y) {
            *bi += yi;
        }
    }

    /// Sets each element's free strain to α·(T − t0), as its thermal expansion: temps, every node's temperature (°C,
    /// quadratic through each element); alpha, each element's expansion (1/K). Each element takes its temperature's
    /// linear part, the least squares fit T₁ (∫(T − T₁)·λᵢ dV = 0 for each barycentric λᵢ), since its strain is linear:
    /// the load it makes is then exactly that of the whole (∇N is linear, so ∫T·∇N dV = ∫T₁·∇N dV), and a temperature
    /// linear through the part leaves no stress. From then on its stresses come from its strain less it, and
    /// warm_load gives what it puts on the nodes. alpha empty takes it off.
    pub fn set_warm(&mut self, temps: &[f64], alpha: &[f64], t0: f64) {
        self.warm.clear();
        if alpha.is_empty() {
            return;
        }
        assert_eq!(temps.len(), self.nodes(), "a temperature a node");
        assert_eq!(alpha.len(), self.el.len(), "an expansion an element");
        self.warm = vec![[0.0; 4]; self.el.len()];
        par::chunks(&mut self.warm, &|o, c| {
            for (i, w) in c.iter_mut().enumerate() {
                let k = o + i;
                let q = &self.el[k];
                let t = q.map(|n| temps[n as usize]);
                // ∫T·λₖ dV over V: −1/60 of each other corner, 1/15 of the middle of each edge k ends and 1/30 of the
                // others (1/30 of each middle, and 1/30 more of k's own)
                let corners = t[0] + t[1] + t[2] + t[3];
                let mids: f64 = t[4..].iter().sum();
                let mut b = [0.0; 4];
                for (m, bm) in b.iter_mut().enumerate() {
                    let own: f64 = CORNER_EDGES[m].iter().map(|&(e, _)| t[e]).sum();
                    *bm = -(corners - t[m]) / 60.0 + (own + mids) / 30.0;
                }
                // the linear mass ∫λᵢλⱼ dV = V·(1 + δᵢⱼ)/20 undone: (20/V)·(I − 11ᵀ/5)
                let sb = (b[0] + b[1] + b[2] + b[3]) / 5.0;
                let a = alpha[k];
                *w = [0, 1, 2, 3].map(|m| a * (20.0 * (b[m] - sb) - t0));
            }
        });
    }

    /// What the free strain (set_warm) puts on the nodes, added into b (3 a node): the forces that would hold every
    /// element where it is with its free strain in it, ∫Bᵀ·C·ε₀ dV.
    pub fn warm_load(&self, b: &mut [f64]) {
        if self.warm.is_empty() {
            return;
        }
        let bo = Out(b.as_mut_ptr());
        self.each_slab(&|k| {
            let (lam, mu) = self.lm[k];
            let c = 3.0 * lam + 2.0 * mu;
            let w = &self.warm[k];
            let sig = [0, 1, 2, 3].map(|m| [c * w[m], c * w[m], c * w[m], 0.0, 0.0, 0.0]);
            let s = c * (w[0] + w[1] + w[2] + w[3]);
            let f = self.forces_of(k, &sig, &[s, s, s, 0.0, 0.0, 0.0]);
            let q = &self.el[k];
            for n in 0..10 {
                let i = 3 * q[n] as usize;
                // SAFETY: inside b; no other element run at once has this node (each_slab)
                unsafe {
                    *bo.at().add(i) += f[n][0];
                    *bo.at().add(i + 1) += f[n][1];
                    *bo.at().add(i + 2) += f[n][2];
                }
            }
        });
    }

    /// Sets each element's modulus, MPa (as a hot plastic softens), keeping its Poisson's ratio. A solve's
    /// preconditioner is made for the stiffness when its unknowns are held, so this goes before that.
    pub fn set_moduli(&mut self, e: Vec<f64>) {
        assert_eq!(e.len(), self.el.len(), "a modulus an element");
        self.lm = e.iter().zip(&self.nu).map(|(&e, &nu)| lame(e, nu)).collect();
        self.e = e;
    }

    /// The strain energy the movements u store in the part (mJ: N·mm), its misfit taken off: ½·wᵀ·K·w, w = u − misfit
    /// (its free strain not: what a mode's shape stores, say).
    pub fn energy(&self, u: &[f64]) -> f64 {
        let w: Vec<f64> = if self.misfit.is_empty() { u.to_vec() } else { u.iter().zip(&self.misfit).map(|(a, b)| a - b).collect() };
        let mut y = vec![0.0; w.len()];
        self.apply(&w, &mut y);
        0.5 * w.iter().zip(&y).map(|(a, b)| a * b).sum::<f64>()
    }

    /// The force across the plane through c square to the unit vector a (what the side a points to pulls on the side
    /// it points from: ∫σ·a dA over where the plane cuts the elements, a bolt's tension along a and its shear across
    /// it) and the area cut, mm². Each element's stress is linear (its sides straight), so each triangle of its cut is
    /// summed exactly by its stress at its middle.
    pub fn section(&self, u: &[f64], c: [f64; 3], a: [f64; 3]) -> ([f64; 3], f64) {
        let mut force = [0.0; 3];
        let mut area = 0.0;
        for (k, q) in self.el.iter().enumerate() {
            let x = [0, 1, 2, 3].map(|i| self.x[q[i] as usize]);
            let s = x.map(|p| (p[0] - c[0]) * a[0] + (p[1] - c[1]) * a[1] + (p[2] - c[2]) * a[2]);
            if s.iter().all(|&v| v >= 0.0) || s.iter().all(|&v| v < 0.0) {
                continue;
            }
            // where the plane cuts the element's edges: the point and its barycentric coordinates
            let mut pts: Vec<([f64; 3], [f64; 4])> = Vec::with_capacity(4);
            for &(i, j) in &EDGES {
                if (s[i] >= 0.0) == (s[j] >= 0.0) {
                    continue;
                }
                let t = s[i] / (s[i] - s[j]);
                let mut l = [0.0; 4];
                l[i] = 1.0 - t;
                l[j] = t;
                pts.push(([0, 1, 2].map(|d| x[i][d] + t * (x[j][d] - x[i][d])), l));
            }
            if pts.len() < 3 {
                continue;
            }
            // round the cut in order (a quadrilateral's corners by their angle about its middle, in the plane)
            let m = [0, 1, 2].map(|d| pts.iter().map(|p| p.0[d]).sum::<f64>() / pts.len() as f64);
            let r0 = sub(pts[0].0, m);
            let r1 = cross(a, r0);
            let ang = |p: &[f64; 3]| {
                let r = sub(*p, m);
                (r[0] * r1[0] + r[1] * r1[1] + r[2] * r1[2]).atan2(r[0] * r0[0] + r[1] * r0[1] + r[2] * r0[2])
            };
            pts.sort_by(|p, q| ang(&p.0).total_cmp(&ang(&q.0)));
            for w in 1..pts.len() - 1 {
                let (p0, p1, p2) = (&pts[0], &pts[w], &pts[w + 1]);
                let n = cross(sub(p1.0, p0.0), sub(p2.0, p0.0));
                let at = 0.5 * (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
                let l = [0, 1, 2, 3].map(|i| (p0.1[i] + p1.1[i] + p2.1[i]) / 3.0);
                let t = sym_dot(&self.stress_at(k, l, u), &a);
                for d in 0..3 {
                    force[d] += at * t[d];
                }
                area += at;
            }
        }
        (force, area)
    }

    /// The stress at each node, recovered from the elements' stresses round it (superconvergent patch recovery, after
    /// Zienkiewicz and Zhu): at each corner node, a quadratic in space fitted by least squares to the stresses at the
    /// middles of the elements round it and round its neighbours, each weighted by its volume, and read at the node;
    /// at each middle node, its edge's two ends' fits read there and averaged. A patch too small or too flat for a
    /// quadratic (one that would magnify the stresses it is fitted to: MOST_GAIN) takes a linear fit, and one too small for that the elements' own stresses at the node averaged by
    /// volume (nodal_mean). Nearer the true stresses than each element's own, most of all at the surface and at
    /// corners, where an element's own stress swings most; the same on any number of threads.
    pub fn nodal_stress(&self, u: &[f64]) -> Vec<[f64; 6]> {
        let ne = self.el.len();
        let nc = self.corners;
        let nn = self.nodes();
        // each element's middle, its stress there (the mean of its linear stress) and its volume: made on the threads
        // into room not cleared first (every entry is written)
        let mut mid: Vec<[f64; 10]> = Vec::with_capacity(ne);
        let mo = Out(mid.as_mut_ptr());
        par::ranges(ne, par::BLOCK, &|a, b| {
            for k in a..b {
                let st = self.stress_at(k, [0.25; 4], u);
                let q = &self.el[k];
                let mut m = [0.0; 10];
                for d in 0..3 {
                    m[d] = 0.25 * (self.x[q[0] as usize][d] + self.x[q[1] as usize][d] + self.x[q[2] as usize][d] + self.x[q[3] as usize][d]);
                }
                m[3..9].copy_from_slice(&st);
                m[9] = self.vol[k];
                // SAFETY: element k's entry, inside the room made
                unsafe { mo.at().add(k).write(m) };
            }
        });
        // SAFETY: every entry is written
        unsafe { mid.set_len(ne) };
        // the elements round each corner node
        let mut first = vec![0u32; nc + 1];
        for q in &self.el {
            for &v in &q[..4] {
                first[v as usize + 1] += 1;
            }
        }
        for i in 0..nc {
            first[i + 1] += first[i];
        }
        let mut fill = first.clone();
        let mut list = vec![0u32; first[nc] as usize];
        for (k, q) in self.el.iter().enumerate() {
            for &v in &q[..4] {
                list[fill[v as usize] as usize] = k as u32;
                fill[v as usize] += 1;
            }
        }
        let round = |v: usize| &list[first[v] as usize..first[v + 1] as usize];
        // the fits: per corner node, its scale and its quadratic's ten coefficients a stress component (none: NaN)
        let mut out = vec![[0.0; 6]; nn];
        // (every corner's fit is written below, none where it has none)
        let mut fits: Vec<Fit> = Vec::with_capacity(nc);
        {
            let (oo, fo) = (Out(out.as_mut_ptr()), Out(fits.as_mut_ptr()));
            let p = par::pieces_for(nc);
            let next = std::sync::atomic::AtomicUsize::new(0);
            par::each_piece(p, &|_| {
                // per piece: the corner nodes met round the one in hand (each marked with it), a bit per element for the
                // patch, and the fit's terms
                let mut near: Vec<u32> = Vec::new();
                let mut seen = vec![u32::MAX; nc];
                let mut patch: Vec<u32> = Vec::new();
                let mut bits = vec![0u64; ne.div_ceil(64)];
                let mut terms: Vec<Term> = Vec::new();
                par::blocks_in_turn(&next, nc, 32, &mut |a, b| {
                for v in a..b {
                    near.clear();
                    for &k in round(v) {
                        for &w in &self.el[k as usize][..4] {
                            if seen[w as usize] != v as u32 {
                                seen[w as usize] = v as u32;
                                near.push(w);
                            }
                        }
                    }
                    // the patch: the elements round those corners, each once and in order (as sorting them would give),
                    // from their bits over the span the rounds take (each round in order); sorted where that is wide
                    let (mut lo, mut hi) = (usize::MAX, 0);
                    let mut raw = 0;
                    for &w in &near {
                        let r = round(w as usize);
                        if let (Some(&f), Some(&l)) = (r.first(), r.last()) {
                            lo = lo.min(f as usize);
                            hi = hi.max(l as usize);
                        }
                        raw += r.len();
                    }
                    patch.clear();
                    if raw > 0 && hi / 64 - lo / 64 < 16 * raw {
                        for &w in &near {
                            for &k in round(w as usize) {
                                bits[k as usize / 64] |= 1 << (k % 64);
                            }
                        }
                        for (i, word) in bits[lo / 64..=hi / 64].iter_mut().enumerate() {
                            let mut x = std::mem::take(word);
                            while x != 0 {
                                patch.push(((lo / 64 + i) * 64) as u32 + x.trailing_zeros());
                                x &= x - 1;
                            }
                        }
                    } else {
                        for &w in &near {
                            patch.extend_from_slice(round(w as usize));
                        }
                        patch.sort_unstable();
                        patch.dedup();
                    }
                    let fit = fit_patch(self.x[v], &patch, &mid, &mut terms);
                    let value = match &fit {
                        Some(f) => f.c[0],
                        None => self.mean_at(v as u32, round(v), u),
                    };
                    // SAFETY: each corner node v is written by the one thread that took its block, inside the room made
                    unsafe {
                        *oo.at().add(v) = value;
                        fo.at().add(v).write(fit.unwrap_or(Fit { scale: 0.0, c: [[f64::NAN; 6]; 10] }));
                    }
                }
                });
            });
            // SAFETY: every corner's fit is written
            unsafe { fits.set_len(nc) };
        }
        // the middle nodes: from their edge's ends' fits
        let ends = &self.ends;
        par::chunks(&mut out[nc..], &|a, c| {
            for (i, o) in c.iter_mut().enumerate() {
                let m = nc + a + i;
                let (p, q) = ends[a + i];
                let at = self.x[m];
                let (fp, fq) = (fits[p as usize].at(self.x[p as usize], at), fits[q as usize].at(self.x[q as usize], at));
                *o = match (fp, fq) {
                    (Some(x), Some(y)) => [0, 1, 2, 3, 4, 5].map(|c| 0.5 * (x[c] + y[c])),
                    (Some(x), None) | (None, Some(x)) => x,
                    // neither end has a fit: between the two ends' stresses
                    (None, None) => {
                        let (x, y) = (self.mean_at(p, round(p as usize), u), self.mean_at(q, round(q as usize), u));
                        [0, 1, 2, 3, 4, 5].map(|c| 0.5 * (x[c] + y[c]))
                    }
                };
            }
        });
        out
    }

    /// The elements' own stresses at corner node v, averaged over the elements round it by volume.
    fn mean_at(&self, v: u32, round: &[u32], u: &[f64]) -> [f64; 6] {
        let mut s = [0.0; 6];
        let mut w = 0.0;
        for &k in round {
            let k = k as usize;
            let i = self.el[k][..4].iter().position(|&x| x == v).unwrap();
            let mut l = [0.0; 4];
            l[i] = 1.0;
            let t = self.stress_at(k, l, u);
            for c in 0..6 {
                s[c] += self.vol[k] * t[c];
            }
            w += self.vol[k];
        }
        if w > 0.0 {
            for c in s.iter_mut() {
                *c /= w;
            }
        }
        s
    }

    /// The stress at each node: each element's own there, averaged over the elements round it (by volume).
    pub fn nodal_mean(&self, u: &[f64]) -> Vec<[f64; 6]> {
        let mut s = vec![[0.0; 6]; self.nodes()];
        let mut w = vec![0.0; self.nodes()];
        const AT: [[f64; 4]; 10] = [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
            [0.5, 0.5, 0.0, 0.0],
            [0.0, 0.5, 0.5, 0.0],
            [0.5, 0.0, 0.5, 0.0],
            [0.5, 0.0, 0.0, 0.5],
            [0.0, 0.5, 0.0, 0.5],
            [0.0, 0.0, 0.5, 0.5],
        ];
        let (so, wo) = (Out(s.as_mut_ptr()), Out(w.as_mut_ptr()));
        self.each_slab(&|k| {
            let q = &self.el[k];
            let v = self.vol[k];
            for n in 0..10 {
                let t = self.stress_at(k, AT[n], u);
                // SAFETY: as in apply
                unsafe {
                    let sn = &mut *so.at().add(q[n] as usize);
                    for c in 0..6 {
                        sn[c] += v * t[c];
                    }
                    *wo.at().add(q[n] as usize) += v;
                }
            }
        });
        par::chunks(&mut s, &|a, c| {
            for (i, si) in c.iter_mut().enumerate() {
                let wi = w[a + i];
                if wi > 0.0 {
                    for v in si.iter_mut() {
                        *v /= wi;
                    }
                }
            }
        });
        s
    }
}

/// A patch's fitted stress round a corner node: a polynomial in (x − node) / scale, its coefficients in the order 1, x,
/// y, z, x², y², z², xy, yz, zx, per stress component (a linear fit has its last six zero).
#[derive(Clone, Copy)]
struct Fit {
    scale: f64,
    c: [[f64; 6]; 10],
}

impl Fit {
    /// The fit read at p (none where the node had no fit).
    fn at(&self, node: [f64; 3], p: [f64; 3]) -> Option<[f64; 6]> {
        if self.c[0][0].is_nan() {
            return None;
        }
        let b = basis([(p[0] - node[0]) / self.scale, (p[1] - node[1]) / self.scale, (p[2] - node[2]) / self.scale]);
        let mut s = [0.0; 6];
        for (i, bi) in b.iter().enumerate() {
            for c in 0..6 {
                s[c] += bi * self.c[i][c];
            }
        }
        Some(s)
    }
}

fn basis(x: [f64; 3]) -> [f64; 10] {
    [1.0, x[0], x[1], x[2], x[0] * x[0], x[1] * x[1], x[2] * x[2], x[0] * x[1], x[1] * x[2], x[2] * x[0]]
}

/// The least-squares fit round a corner node at `at` to the stresses at the middles of the patch's elements, each
/// weighted by its volume (`mid`: per element its middle, its stress there and its volume).
fn fit_patch(at: [f64; 3], patch: &[u32], mid: &[[f64; 10]], terms: &mut Vec<Term>) -> Option<Fit> {
    if patch.len() < 6 {
        return None;
    }
    // the farthest middle's distance, the root of the largest square: a root is the same to the last bit in every
    // build, where a hypot comes from each build's own maths library and may differ in its last bit
    let mut far: f64 = 0.0;
    for &k in patch {
        let m = &mid[k as usize];
        let (x, y, z) = (m[0] - at[0], m[1] - at[1], m[2] - at[2]);
        far = far.max(x * x + y * y + z * z);
    }
    let scale = far.sqrt();
    if !(scale > 0.0) {
        return None;
    }
    // each middle's terms: its basis about the node, those times its volume, its stress
    terms.clear();
    for &k in patch {
        let m = &mid[k as usize];
        let b = basis([(m[0] - at[0]) / scale, (m[1] - at[1]) / scale, (m[2] - at[2]) / scale]);
        let w = m[9];
        terms.push(Term { b, wb: b.map(|v| w * v), s: [m[3], m[4], m[5], m[6], m[7], m[8]] });
    }
    // quadratic where the patch holds well over its ten coefficients, else linear
    for nb in [10usize, 4] {
        if patch.len() < if nb == 10 { 14 } else { 6 } {
            continue;
        }
        let (mut a, mut r) = if nb == 10 { moments::<10>(terms) } else { moments::<4>(terms) };
        if let Some(c) = cholesky_solve(&mut a, &mut r, nb) {
            if gain(&a, terms, nb) > MOST_GAIN {
                continue;
            }
            let mut f = Fit { scale, c: [[0.0; 6]; 10] };
            f.c[..nb].copy_from_slice(&c[..nb]);
            return Some(f);
        }
    }
    None
}

/// A fit whose value at its node may magnify the stresses it is fitted to by more than this is not used. Fits magnify
/// them 2.3 times on the usual node and up to 10 on all but one in a couple of hundred (the foot hub of a robot's leg,
/// 3,688 corner nodes); at the end of a thin rim, where the middles all but lie on one quadratic surface, 18,000 times:
/// the stresses of 26 MPa round it read 56,000.
const MOST_GAIN: f64 = 20.0;

/// How much a fit's value at its node may magnify the stresses it is fitted to: the sum of the sizes of the weights it
/// gives them. It depends on where the patch's middles lie, not on the stresses. l: the fit's Cholesky factor (n × n).
fn gain(l: &[[f64; 10]; 10], terms: &[Term], n: usize) -> f64 {
    let mut x = [0.0; 10];
    x[0] = 1.0;
    for i in 0..n {
        for k in 0..i {
            x[i] -= l[i][k] * x[k];
        }
        x[i] /= l[i][i];
    }
    for i in (0..n).rev() {
        for k in i + 1..n {
            x[i] -= l[k][i] * x[k];
        }
        x[i] /= l[i][i];
    }
    terms.iter().map(|t| (0..n).map(|i| t.wb[i] * x[i]).sum::<f64>().abs()).sum()
}

/// A patch middle's terms in a fit: its basis about the node, those times its element's volume, and its stress.
struct Term {
    b: [f64; 10],
    wb: [f64; 10],
    s: [f64; 6],
}

/// A fit's normal equations over the first NB terms of the basis (the lower triangle) and its right-hand sides, each
/// middle weighted by its element's volume: a row at a time over the whole patch, so the row's sums stay in registers.
/// Each sum still takes the middles in the patch's order, so it is what summing middle by middle gives.
#[inline(never)]
fn moments<const NB: usize>(terms: &[Term]) -> ([[f64; 10]; 10], [[f64; 6]; 10]) {
    let mut a = [[0.0; 10]; 10];
    let mut r = [[0.0; 6]; 10];
    moment_row::<0>(terms, &mut a, &mut r);
    moment_row::<1>(terms, &mut a, &mut r);
    moment_row::<2>(terms, &mut a, &mut r);
    moment_row::<3>(terms, &mut a, &mut r);
    if NB == 10 {
        moment_row::<4>(terms, &mut a, &mut r);
        moment_row::<5>(terms, &mut a, &mut r);
        moment_row::<6>(terms, &mut a, &mut r);
        moment_row::<7>(terms, &mut a, &mut r);
        moment_row::<8>(terms, &mut a, &mut r);
        moment_row::<9>(terms, &mut a, &mut r);
    }
    (a, r)
}

/// Row I of the normal equations (its entries up to the diagonal) and of the right-hand sides.
#[inline(always)]
fn moment_row<const I: usize>(terms: &[Term], a: &mut [[f64; 10]; 10], r: &mut [[f64; 6]; 10]) {
    let mut ai = [0.0; 10];
    let mut ri = [0.0; 6];
    for t in terms {
        let wb = t.wb[I];
        for j in 0..=I {
            ai[j] += wb * t.b[j];
        }
        for c in 0..6 {
            ri[c] += wb * t.s[c];
        }
    }
    a[I][..=I].copy_from_slice(&ai[..=I]);
    r[I] = ri;
}

/// Solves the symmetric system held in a's lower triangle (n × n) for the six right-hand sides in r, by Cholesky:
/// none when a pivot falls under 1e-10 of the largest diagonal (a patch too flat for the fit).
fn cholesky_solve(a: &mut [[f64; 10]; 10], r: &mut [[f64; 6]; 10], n: usize) -> Option<[[f64; 6]; 10]> {
    let big = (0..n).map(|i| a[i][i]).fold(0.0, f64::max);
    for j in 0..n {
        let mut d = a[j][j];
        for k in 0..j {
            d -= a[j][k] * a[j][k];
        }
        if !(d > 1e-10 * big) {
            return None;
        }
        let d = d.sqrt();
        a[j][j] = d;
        for i in j + 1..n {
            let mut s = a[i][j];
            for k in 0..j {
                s -= a[i][k] * a[j][k];
            }
            a[i][j] = s / d;
        }
    }
    // forward, then back
    for c in 0..6 {
        for i in 0..n {
            let mut s = r[i][c];
            for k in 0..i {
                s -= a[i][k] * r[k][c];
            }
            r[i][c] = s / a[i][i];
        }
        for i in (0..n).rev() {
            let mut s = r[i][c];
            for k in i + 1..n {
                s -= a[k][i] * r[k][c];
            }
            r[i][c] = s / a[i][i];
        }
    }
    Some(*r)
}

/// Each element's ten nodes (its corners, then its edges' middles, numbered from `corners` in the order they are
/// first met element by element) and each middle's edge in that order. On the threads: each finds, in the order met,
/// the edges whose lower end falls to it, and the lists are then merged in that order.
fn middles(corners: usize, tets: &[[u32; 4]]) -> (Vec<[u32; 10]>, Vec<(u32, u32)>) {
    let n = tets.len();
    let p = if n >= 2 * par::BLOCK { par::pieces() } else { 1 };
    // per piece: its edges in the order first met (where: element × 6 + edge); and per element's edge, its place in
    // its piece's list
    let mut found: Vec<Vec<(usize, (u32, u32))>> = vec![Vec::new(); p];
    let mut place = vec![0u32; 6 * n];
    {
        let (fo, po) = (Out(found.as_mut_ptr()), Out(place.as_mut_ptr()));
        par::each_piece(p, &|t| {
            let mut list = Vec::with_capacity(3 * n / (2 * p) + 16);
            let mut at: FxMap<(u32, u32), u32> = map(3 * n / (2 * p) + 16);
            par::blocks(0, n, 4096, &mut |a, b| {
                for (i, q) in tets[a..b].iter().enumerate() {
                    for (k, &(u, v)) in EDGES.iter().enumerate() {
                        let ab = (q[u].min(q[v]), q[u].max(q[v]));
                        if par::share(ab.0, p) == t {
                            let w = 6 * (a + i) + k;
                            let l = *at.entry(ab).or_insert_with(|| {
                                list.push((w, ab));
                                list.len() as u32 - 1
                            });
                            // SAFETY: an element's edge goes to one piece only, which writes its place
                            unsafe { *po.at().add(w) = l };
                        }
                    }
                }
            });
            // SAFETY: piece t writes only its own entry
            unsafe { *fo.at().add(t) = list };
        });
    }
    // merged in the order met: each edge's number
    let mut ends = Vec::with_capacity(found.iter().map(|f| f.len()).sum());
    let mut number: Vec<Vec<u32>> = found.iter().map(|f| vec![0u32; f.len()]).collect();
    let mut next = vec![0usize; p];
    loop {
        let mut first: Option<(usize, usize)> = None;
        for t in 0..p {
            if let Some(&(w, _)) = found[t].get(next[t]) {
                if first.is_none_or(|f| w < f.0) {
                    first = Some((w, t));
                }
            }
        }
        let Some((_, t)) = first else { break };
        number[t][next[t]] = (corners + ends.len()) as u32;
        ends.push(found[t][next[t]].1);
        next[t] += 1;
    }
    let mut el = vec![[0u32; 10]; n];
    par::chunks(&mut el, &|o, c| {
        for (i, q) in c.iter_mut().enumerate() {
            let t4 = &tets[o + i];
            q[..4].copy_from_slice(t4);
            for (k, &(u, v)) in EDGES.iter().enumerate() {
                q[4 + k] = number[par::share(t4[u].min(t4[v]), p)][place[6 * (o + i) + k] as usize];
            }
        }
    });
    (el, ends)
}

/// The boundary's faces: those of one element only, as element × 4 + the corner each is opposite, in that order. On
/// the threads, each counting the faces whose lowest corner falls to it.
pub(super) fn boundary<const N: usize>(el: &[[u32; N]]) -> Vec<usize> {
    let n = el.len();
    let p = if n >= 2 * par::BLOCK { par::pieces() } else { 1 };
    let mut once: Vec<Vec<usize>> = vec![Vec::new(); p];
    {
        let oo = Out(once.as_mut_ptr());
        par::each_piece(p, &|t| {
            let mut seen: FxMap<[u32; 3], (u32, usize)> = map(2 * n / p + 16);
            par::blocks(0, n, 4096, &mut |a, b| {
                for (k, q) in el[a..b].iter().enumerate() {
                    for f in 0..4 {
                        let mut c = [q[(f + 1) % 4], q[(f + 2) % 4], q[(f + 3) % 4]];
                        c.sort_unstable();
                        if par::share(c[0], p) == t {
                            seen.entry(c).and_modify(|s| s.0 += 1).or_insert((1, (a + k) * 4 + f));
                        }
                    }
                }
            });
            let keys = seen.into_values().filter(|s| s.0 == 1).map(|s| s.1).collect();
            // SAFETY: piece t writes only its own entry
            unsafe { *oo.at().add(t) = keys };
        });
    }
    let mut keys = once.concat();
    keys.sort_unstable();
    keys
}

/// The elements' order (`tets`, a corner mesh's) in slabs across the mesh's longest side (see Tet10::slabs), and where
/// each slab starts: each slab about a sixty-fourth of the elements and wider than twice the widest element, its
/// elements in Morton order of their middles (a curve through space that keeps near ones near in the order).
fn slabs_of(x: &[[f64; 3]], tets: &[[u32; 4]]) -> (Vec<u32>, Vec<u32>) {
    let n = tets.len();
    if n == 0 {
        return (Vec::new(), vec![0, 0]);
    }
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for p in x {
        for a in 0..3 {
            lo[a] = lo[a].min(p[a]);
            hi[a] = hi[a].max(p[a]);
        }
    }
    let axis = (0..3).max_by(|&a, &b| (hi[a] - lo[a]).total_cmp(&(hi[b] - lo[b]))).unwrap();
    let mut widest: f64 = 0.0;
    let mid: Vec<[f64; 3]> = tets
        .iter()
        .map(|q| {
            let c = q.map(|v| x[v as usize][axis]);
            let (a, b) = (c.iter().cloned().fold(f64::INFINITY, f64::min), c.iter().cloned().fold(f64::NEG_INFINITY, f64::max));
            widest = widest.max(b - a);
            [0, 1, 2].map(|d| (x[q[0] as usize][d] + x[q[1] as usize][d] + x[q[2] as usize][d] + x[q[3] as usize][d]) / 4.0)
        })
        .collect();
    // by the middles along the axis, then by number: as total_cmp orders them, its order of the bits as integers
    let mut by: Vec<(u64, u32)> = mid
        .iter()
        .enumerate()
        .map(|(k, c)| {
            let b = c[axis].to_bits() as i64;
            let t = b ^ ((((b >> 63) as u64) >> 1) as i64);
            ((t as u64) ^ (1 << 63), k as u32)
        })
        .collect();
    by.sort_unstable();
    let mut order: Vec<u32> = by.into_iter().map(|(_, k)| k).collect();
    // cut where a slab has its share of elements and is wider than two of the widest (by its middles' spread)
    let at = |i: usize| mid[order[i] as usize][axis];
    let share = (n / 64).max(1);
    let gap = 2.0 * widest * (1.0 + 1e-9) + 1e-12;
    let mut slabs = vec![0u32];
    let mut from = 0usize;
    for i in 1..n {
        if i - from >= share && at(i - 1) - at(from) > gap && at(i) > at(i - 1) {
            slabs.push(i as u32);
            from = i;
        }
    }
    // the last slab too narrow: into the one before
    if slabs.len() > 1 && at(n - 1) - at(from) <= gap {
        slabs.pop();
    }
    slabs.push(n as u32);
    // no corner in two slabs of the same parity (else one slab for all); nor then a middle node, whose elements all
    // have both its edge's corners
    let mut last = vec![[u32::MAX; 2]; x.len()];
    'check: for s in 0..slabs.len() - 1 {
        for &k in &order[slabs[s] as usize..slabs[s + 1] as usize] {
            for &v in &tets[k as usize] {
                let l = &mut last[v as usize][s % 2];
                if *l != u32::MAX && *l != s as u32 {
                    slabs = vec![0, n as u32];
                    break 'check;
                }
                *l = s as u32;
            }
        }
    }
    // each slab's elements in Morton order: the bits of the middle's three coordinates (on the mesh's box) interleaved
    let key = |c: [f64; 3]| -> u64 {
        let q = [0, 1, 2].map(|a| ((c[a] - lo[a]) / (hi[a] - lo[a]).max(1e-300) * 1_048_575.0).clamp(0.0, 1_048_575.0) as u64);
        let mut k = 0u64;
        for b in (0..20).rev() {
            for v in q {
                k = (k << 1) | ((v >> b) & 1);
            }
        }
        k
    };
    let ns = slabs.len() - 1;
    let p = if ns > 1 { par::pieces().min(ns) } else { 1 };
    let oo = Out(order.as_mut_ptr());
    par::each_piece(p, &|t| {
        for s in (t..ns).step_by(p) {
            let (a, b) = (slabs[s] as usize, slabs[s + 1] as usize);
            // SAFETY: slab s's part of the order is this piece's own
            let part = unsafe { std::slice::from_raw_parts_mut(oo.at().add(a), b - a) };
            let mut by: Vec<(u64, u32)> = part.iter().map(|&k| (key(mid[k as usize]), k)).collect();
            by.sort_unstable();
            for (o, (_, k)) in part.iter_mut().zip(by) {
                *o = k;
            }
        }
    });
    (order, slabs)
}

#[inline]
fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

/// von Mises stress.
pub fn mises(s: &[f64; 6]) -> f64 {
    let (a, b, c) = (s[0] - s[1], s[1] - s[2], s[2] - s[0]);
    (0.5 * (a * a + b * b + c * c) + 3.0 * (s[3] * s[3] + s[4] * s[4] + s[5] * s[5])).sqrt()
}

#[cfg(test)]
mod fit_tests {
    use super::*;

    /// Middles spread through a box beside the node, all but on one plane (`thick`: how far off it), with stresses of
    /// 10 give or take 1.
    fn patch(thick: f64) -> Vec<[f64; 10]> {
        let mut out = Vec::new();
        let mut q = 7u32;
        let mut next = || {
            q = q.wrapping_mul(1103515245).wrapping_add(12345);
            f64::from((q >> 16) & 0x7fff) / 32768.0
        };
        for _ in 0..40 {
            let (x, y, z) = (0.3 + next(), next() - 0.5, thick * (next() - 0.5));
            let s = 10.0 + 2.0 * (next() - 0.5);
            out.push([x, y, z, s, s, s, 0.0, 0.0, 0.0, 1.0]);
        }
        out
    }

    #[test]
    fn a_flat_patch_never_magnifies_its_stresses() {
        let all: Vec<u32> = (0..40).collect();
        for thick in [1.0, 0.1, 0.01, 1e-3, 1e-4] {
            let mid = patch(thick);
            // (beside the plane the middles lie on, where a fit has next to nothing to go by)
            let at = [0.0, 0.0, 0.3];
            let mut terms = Vec::new();
            if let Some(f) = fit_patch(at, &all, &mid, &mut terms) {
                assert!((f.c[0][0] - 10.0).abs() < 2.0 * MOST_GAIN, "thick {thick}: {}", f.c[0][0]);
            }
        }
        // and a sound patch keeps its quadratic: one given exactly comes back
        let mut mid = patch(1.0);
        for m in &mut mid {
            m[3] = 5.0 + 2.0 * m[0] - m[1] * m[2] + 3.0 * m[0] * m[0];
        }
        let f = fit_patch([0.0, 0.0, 0.0], &all, &mid, &mut Vec::new()).expect("a fit");
        assert!((f.c[0][0] - 5.0).abs() < 1e-9, "{}", f.c[0][0]);
    }
}
