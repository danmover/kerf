//! A flat three-node shell triangle with six freedoms a corner, for thin walls: Allman's membrane, whose midside
//! movements come from the corners' turns about the triangle's normal, and the discrete Kirchhoff plate (DKT), whose
//! slopes follow the Kirchhoff condition along each edge; built from their definitions (quadratic fields constrained at
//! the midsides) as src/analysis/fe/shellElement.ts builds them, with one change:
//!
//! - The wall lies on its middle surface: the triangle is built there (its corners moved along the surface's normal,
//!   given per corner, to the middle of the material) and joined to the corners given (on a face of the wall) by rigid
//!   links. An offset section on the face's own triangles (as shellElement.ts lays a wall behind its face) has to
//!   match the face's stretch to the plate's slopes, which its fields cannot do exactly: 1.4% too stiff on the
//!   pinched cylinder at the app's standard size, against 0.1% here.
//!
//! Tried and left out: taking Allman's turns about the true surface's normal along each edge (the mean of its corners')
//! instead of the triangle's own. It frees a coarse doubly curved wall from membrane locking (the pinched hemisphere
//! with 2,048 triangles: −1.8% of the answer against −12.9%), but on a stretched tube meshed unevenly it lets the
//! bending turns into the membrane, and the hoop strain scatters four times as much: a carbon tube's ply checks then
//! read 10% low at the standard size, against 5%. At the app's sizes both are within 1% on the hemisphere.
//!
//! Local axes: z the middle triangle's normal (right-handed from its corner order), x the face triangle's first edge
//! laid into the middle triangle's plane, y = z × x.
//! Freedoms per corner, in those axes: u v w (moves) and θx θy θz (turns). A turn θx lifts the surface toward +y
//! (∂w/∂y = θx), a turn θy lowers it toward +x (∂w/∂x = −θy).

pub type V3 = [f64; 3];

fn sub(a: V3, b: V3) -> V3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn cross(a: V3, b: V3) -> V3 {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
fn dot(a: V3, b: V3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn len(a: V3) -> f64 {
    dot(a, a).sqrt()
}
fn unit(a: V3) -> V3 {
    let l = len(a);
    let l = if l > 0.0 { l } else { 1.0 };
    [a[0] / l, a[1] / l, a[2] / l]
}

/// A wall's section: its stretching, coupling and bending stiffness (3 × 3 each, rows ε_x ε_y γ_xy in the triangle's
/// axes) about the surface the corners are given on; how far the middle of the material lies from that surface along
/// the normal (negative: behind it); and its in-plane shear stiffness per width (G·t, or a laminate's A66), which ties
/// Allman's turns to the membrane's own.
#[derive(Clone, Copy, Debug)]
pub struct Section {
    pub a: [f64; 9],
    pub b: [f64; 9],
    pub d: [f64; 9],
    pub off: f64,
    pub gt: f64,
}

impl Section {
    /// An even isotropic wall from z0 to z1 along the normal from the surface the corners are given on.
    pub fn isotropic(e: f64, nu: f64, z0: f64, z1: f64) -> Section {
        let q = plane_q(e, nu);
        let (ta, tb, td) = (z1 - z0, (z1 * z1 - z0 * z0) / 2.0, (z1 * z1 * z1 - z0 * z0 * z0) / 3.0);
        Section { a: q.map(|v| v * ta), b: q.map(|v| v * tb), d: q.map(|v| v * td), off: (z0 + z1) / 2.0, gt: e / (2.0 * (1.0 + nu)) * ta }
    }
    /// The same section about its own middle surface (z measured from it): B' = B − off·A, D' = D − 2·off·B + off²·A.
    fn about_middle(&self) -> ([f64; 9], [f64; 9], [f64; 9]) {
        let o = self.off;
        let mut b = [0.0; 9];
        let mut d = [0.0; 9];
        for i in 0..9 {
            b[i] = self.b[i] - o * self.a[i];
            d[i] = self.d[i] - 2.0 * o * self.b[i] + o * o * self.a[i];
        }
        (self.a, b, d)
    }
}

/// Plane-stress stiffness of an isotropic layer, rows ε_x ε_y γ_xy.
pub fn plane_q(e: f64, nu: f64) -> [f64; 9] {
    let f = e / (1.0 - nu * nu);
    [f, f * nu, 0.0, f * nu, f, 0.0, 0.0, 0.0, f * (1.0 - nu) / 2.0]
}

/// The face triangle's axes in the world (rows x, y, z), as shellFrame makes them.
pub fn frame(p1: V3, p2: V3, p3: V3) -> [f64; 9] {
    let e1 = unit(sub(p2, p1));
    let e3 = unit(cross(sub(p2, p1), sub(p3, p1)));
    let e2 = cross(e3, e1);
    [e1[0], e1[1], e1[2], e2[0], e2[1], e2[2], e3[0], e3[1], e3[2]]
}

/// The triangle in its own plane.
#[derive(Clone, Copy, Debug)]
pub struct Tri {
    /// ∂L_i/∂x, ∂L_i/∂y
    pub bx: [f64; 3],
    pub by: [f64; 3],
    pub area: f64,
    /// per edge k = 0 (1→2), 1 (2→3), 2 (3→1): length, unit tangent and outward normal
    pub l: [f64; 3],
    pub t: [[f64; 2]; 3],
    pub n: [[f64; 2]; 3],
}

pub fn tri(xy: &[f64; 6]) -> Tri {
    let [x1, y1, x2, y2, x3, y3] = *xy;
    let a2 = (x2 - x1) * (y3 - y1) - (x3 - x1) * (y2 - y1);
    let bx = [(y2 - y3) / a2, (y3 - y1) / a2, (y1 - y2) / a2];
    let by = [(x3 - x2) / a2, (x1 - x3) / a2, (x2 - x1) / a2];
    let p = [[x1, y1], [x2, y2], [x3, y3]];
    let mut l = [0.0; 3];
    let mut t = [[0.0; 2]; 3];
    let mut n = [[0.0; 2]; 3];
    for k in 0..3 {
        let (a, b) = (p[k], p[(k + 1) % 3]);
        let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
        let ln = (dx * dx + dy * dy).sqrt();
        l[k] = ln;
        t[k] = [dx / ln, dy / ln];
        // outward: the inside of a counter-clockwise triangle lies to the left of each edge
        n[k] = [dy / ln, -dx / ln];
    }
    Tri { bx, by, area: a2 / 2.0, l, t, n }
}

/// Derivatives of the six quadratic shape functions (corners 1–3, midsides of 1-2, 2-3, 3-1) at area coordinates L.
fn dn6(t: &Tri, l: [f64; 3], dx: &mut [f64; 6], dy: &mut [f64; 6]) {
    let [l1, l2, l3] = l;
    let g = [[4.0 * l1 - 1.0, 0.0, 0.0], [0.0, 4.0 * l2 - 1.0, 0.0], [0.0, 0.0, 4.0 * l3 - 1.0], [4.0 * l2, 4.0 * l1, 0.0], [0.0, 4.0 * l3, 4.0 * l2], [4.0 * l3, 0.0, 4.0 * l1]];
    for a in 0..6 {
        dx[a] = g[a][0] * t.bx[0] + g[a][1] * t.bx[1] + g[a][2] * t.bx[2];
        dy[a] = g[a][0] * t.by[0] + g[a][1] * t.by[1] + g[a][2] * t.by[2];
    }
}

/// The six quadratic shape functions at area coordinates L.
pub fn n6(l: [f64; 3]) -> [f64; 6] {
    let [l1, l2, l3] = l;
    [l1 * (2.0 * l1 - 1.0), l2 * (2.0 * l2 - 1.0), l3 * (2.0 * l3 - 1.0), 4.0 * l1 * l2, 4.0 * l2 * l3, 4.0 * l3 * l1]
}

/// Allman: the six-node in-plane field's (u, v) at corners and midsides from the 18 local freedoms (12 × 18, row-major).
/// Each midside moves as the mean of its corners plus (l/8)·(θz_j − θz_i)·n, along the edge's outward normal n.
fn allman(t: &Tri) -> [f64; 12 * 18] {
    let mut m = [0.0; 12 * 18];
    for a in 0..3 {
        m[(2 * a) * 18 + 6 * a] = 1.0;
        m[(2 * a + 1) * 18 + 6 * a + 1] = 1.0;
    }
    for k in 0..3 {
        let (i, j) = (k, (k + 1) % 3);
        let (ru, rv) = ((6 + 2 * k) * 18, (7 + 2 * k) * 18);
        let f = t.l[k] / 8.0;
        m[ru + 6 * i] += 0.5;
        m[ru + 6 * j] += 0.5;
        m[rv + 6 * i + 1] += 0.5;
        m[rv + 6 * j + 1] += 0.5;
        m[ru + 6 * j + 5] += f * t.n[k][0];
        m[ru + 6 * i + 5] -= f * t.n[k][0];
        m[rv + 6 * j + 5] += f * t.n[k][1];
        m[rv + 6 * i + 5] -= f * t.n[k][1];
    }
    m
}

/// Local indices of the bending freedoms (w, θx, θy) of each corner.
const BEND: [usize; 9] = [2, 3, 4, 8, 9, 10, 14, 15, 16];

/// DKT: the six-node slope field (∂w/∂x, ∂w/∂y) at corners and midsides from the corners' (w, θx, θy) (12 × 9).
/// Corner slopes are the corners' turns; along each edge w is the cubic its ends give, so the midside's slope along
/// the edge is 3/2 (w_j − w_i)/l − (s_i + s_j)·t/4, and across the edge it is the mean of the corners'.
fn dkt(t: &Tri) -> [f64; 12 * 9] {
    let mut m = [0.0; 12 * 9];
    // corner slope (sx, sy) = (−θy, θx): adds k·(cx·sx_a + cy·sy_a) to a row
    let cs = |m: &mut [f64; 108], row: usize, a: usize, cx: f64, cy: f64, k: f64| {
        m[row * 9 + 3 * a + 2] += -k * cx;
        m[row * 9 + 3 * a + 1] += k * cy;
    };
    for a in 0..3 {
        cs(&mut m, 2 * a, a, 1.0, 0.0, 1.0);
        cs(&mut m, 2 * a + 1, a, 0.0, 1.0, 1.0);
    }
    for k in 0..3 {
        let (i, j) = (k, (k + 1) % 3);
        let [tx, ty] = t.t[k];
        let [nx, ny] = t.n[k];
        let l = t.l[k];
        for comp in 0..2 {
            let row = 6 + 2 * k + comp;
            let (tc, nc) = if comp == 0 { (tx, nx) } else { (ty, ny) };
            m[row * 9 + 3 * j] += (1.5 / l) * tc;
            m[row * 9 + 3 * i] -= (1.5 / l) * tc;
            for a in [i, j] {
                cs(&mut m, row, a, tx, ty, -0.25 * tc);
                cs(&mut m, row, a, nx, ny, 0.5 * nc);
            }
        }
    }
    m
}

/// Generalised strains [ε_x ε_y γ_xy κ_x κ_y κ_xy] at area coordinates L from the 18 local freedoms (6 × 18).
fn strain_op(t: &Tri, tm: &[f64; 216], sb: &[f64; 108], l: [f64; 3]) -> [f64; 6 * 18] {
    let mut dx = [0.0; 6];
    let mut dy = [0.0; 6];
    dn6(t, l, &mut dx, &mut dy);
    let mut g = [0.0; 6 * 18];
    // rows ∂f_x/∂x, ∂f_y/∂y, ∂f_x/∂y + ∂f_y/∂x of a six-node field (f_x, f_y)
    for a in 0..6 {
        for q in 0..18 {
            let (fx, fy) = (tm[(2 * a) * 18 + q], tm[(2 * a + 1) * 18 + q]);
            g[q] += dx[a] * fx;
            g[18 + q] += dy[a] * fy;
            g[36 + q] += dy[a] * fx + dx[a] * fy;
        }
        for q in 0..9 {
            let (sx, sy) = (sb[(2 * a) * 9 + q], sb[(2 * a + 1) * 9 + q]);
            // κ = −(∂s_x/∂x, ∂s_y/∂y, ∂s_x/∂y + ∂s_y/∂x): the strain at z is ε + z κ
            g[54 + BEND[q]] -= dx[a] * sx;
            g[72 + BEND[q]] -= dy[a] * sy;
            g[90 + BEND[q]] -= dy[a] * sx + dx[a] * sy;
        }
    }
    g
}

const GAUSS3: [[f64; 3]; 3] = [[0.5, 0.5, 0.0], [0.0, 0.5, 0.5], [0.5, 0.0, 0.5]];

/// Share of the in-plane shear stiffness that ties the corners' mean turn to the membrane's own rotation at the centre.
const DRILL: f64 = 0.05;

/// A triangle made: its stiffness in world freedoms at the corners given, and what its strains need.
#[derive(Clone, Debug)]
pub struct Shell {
    /// 18 × 18, freedoms per corner u v w θx θy θz in world axes, at the corners given
    pub k: Vec<f64>,
    /// the triangle's axes in the world (rows x, y, z): its middle triangle's plane, x along the face's first edge
    pub r: [f64; 9],
    /// the middle triangle in those axes
    pub tri: Tri,
    tm: [f64; 216],
    sb: [f64; 108],
    /// from the corners given to the middle surface, per corner (world)
    off: [V3; 3],
    /// how far the middle lies from the surface given along the normal
    pub moff: f64,
    /// the section about the middle surface (6 × 6: [A B; B D]), and the tie of the corners' mean turn about the normal
    /// to the membrane's rotation (its row and stiffness), for large deflection (large())
    c: [f64; 36],
    gd: [f64; 18],
    kd: f64,
}

/// L (18 × 18): local freedoms at the middle corners from world freedoms at the corners given; per corner
/// [[R, −R·[o]×], [0, R]], as u_mid = u + θ × o.
fn link(r: &[f64; 9], off: &[V3; 3]) -> [f64; 324] {
    let mut l = [0.0; 324];
    for c in 0..3 {
        let o = off[c];
        // [o]× v = o × v; −[o]× = [[0, o2, −o1], [−o2, 0, o0], [o1, −o0, 0]]
        let mo = [[0.0, o[2], -o[1]], [-o[2], 0.0, o[0]], [o[1], -o[0], 0.0]];
        for i in 0..3 {
            for j in 0..3 {
                l[(6 * c + i) * 18 + 6 * c + j] = r[3 * i + j];
                l[(6 * c + 3 + i) * 18 + 6 * c + 3 + j] = r[3 * i + j];
                let mut s = 0.0;
                for m in 0..3 {
                    s += r[3 * i + m] * mo[m][j];
                }
                l[(6 * c + i) * 18 + 6 * c + 3 + j] = s;
            }
        }
    }
    l
}

/// Lᵀ·K·L for 18 × 18 matrices.
fn congruent(k: &[f64], l: &[f64; 324]) -> Vec<f64> {
    let mut kl = vec![0.0; 324];
    for i in 0..18 {
        for m in 0..18 {
            let a = k[i * 18 + m];
            if a == 0.0 {
                continue;
            }
            for j in 0..18 {
                kl[i * 18 + j] += a * l[m * 18 + j];
            }
        }
    }
    let mut out = vec![0.0; 324];
    for m in 0..18 {
        for i in 0..18 {
            let a = l[m * 18 + i];
            if a == 0.0 {
                continue;
            }
            for j in 0..18 {
                out[i * 18 + j] += a * kl[m * 18 + j];
            }
        }
    }
    out
}

impl Shell {
    /// The triangle with corners `x` (on the surface the section is given about), the surface's unit normal at each
    /// corner `d` (on the side the corners turn counter-clockwise round; None: the flat triangle's own) and its section.
    pub fn new(x: [V3; 3], d: Option<[V3; 3]>, sec: &Section) -> Shell {
        let rf = frame(x[0], x[1], x[2]);
        let nf = [rf[6], rf[7], rf[8]];
        // the normals turned to the face's side, where the section's z grows
        let mut d = d.map(|d| d.map(|v| if dot(v, nf) < 0.0 { [-v[0], -v[1], -v[2]] } else { v })).unwrap_or([nf; 3]);
        let mid = |d: &[V3; 3]| -> ([V3; 3], [V3; 3]) {
            let off = [0, 1, 2].map(|c| [sec.off * d[c][0], sec.off * d[c][1], sec.off * d[c][2]]);
            (off, [0, 1, 2].map(|c| [x[c][0] + off[c][0], x[c][1] + off[c][1], x[c][2] + off[c][2]]))
        };
        let (mut off, mut m) = mid(&d);
        // a wall thick against its triangles where the surface turns sharply (the inside of a tight bend) could fold
        // its middle triangle over: there it is the face's own, moved along the face's normal
        let nm = cross(sub(m[1], m[0]), sub(m[2], m[0]));
        let af = len(cross(sub(x[1], x[0]), sub(x[2], x[0])));
        if !(dot(nm, nf) > 0.5 * af) {
            d = [nf; 3];
            (off, m) = mid(&d);
        }
        // the triangle's own axes: z the middle triangle's normal (its corners then lie in its plane), x the face
        // triangle's first edge laid into that plane (so a laminate's fibres keep the angles the face gives them)
        let ez = unit(cross(sub(m[1], m[0]), sub(m[2], m[0])));
        let exf = [rf[0], rf[1], rf[2]];
        let c = dot(exf, ez);
        let ex = unit([exf[0] - c * ez[0], exf[1] - c * ez[1], exf[2] - c * ez[2]]);
        let ey = cross(ez, ex);
        let r = [ex[0], ex[1], ex[2], ey[0], ey[1], ey[2], ez[0], ez[1], ez[2]];
        let rel = |p: V3| {
            let v = sub(p, m[0]);
            [dot(v, ex), dot(v, ey)]
        };
        let (p2, p3) = (rel(m[1]), rel(m[2]));
        let t = tri(&[0.0, 0.0, p2[0], p2[1], p3[0], p3[1]]);
        let tm = allman(&t);
        let sb = dkt(&t);
        let (a, b, dd) = sec.about_middle();
        let mut c = [0.0; 36];
        for i in 0..3 {
            for j in 0..3 {
                c[i * 6 + j] = a[i * 3 + j];
                c[i * 6 + 3 + j] = b[i * 3 + j];
                c[(3 + i) * 6 + j] = b[i * 3 + j];
                c[(3 + i) * 6 + 3 + j] = dd[i * 3 + j];
            }
        }
        let mut k = vec![0.0; 324];
        let mut cg = [0.0; 6 * 18];
        for l in GAUSS3 {
            let g = strain_op(&t, &tm, &sb, l);
            let w = t.area / 3.0;
            cg.fill(0.0);
            for rr in 0..6 {
                for kk in 0..6 {
                    let cv = c[rr * 6 + kk];
                    if cv == 0.0 {
                        continue;
                    }
                    for j in 0..18 {
                        cg[rr * 18 + j] += cv * g[kk * 18 + j];
                    }
                }
            }
            for rr in 0..6 {
                for i in 0..18 {
                    let gv = g[rr * 18 + i];
                    if gv == 0.0 {
                        continue;
                    }
                    for j in 0..18 {
                        k[i * 18 + j] += w * gv * cg[rr * 18 + j];
                    }
                }
            }
        }
        // the corners' mean turn about the normal held to the membrane's rotation at the centre: removes the one free
        // mode of Allman's field
        let (gd, kd) = {
            let mut dx = [0.0; 6];
            let mut dy = [0.0; 6];
            dn6(&t, [1.0 / 3.0; 3], &mut dx, &mut dy);
            // ω0 = ½(∂v/∂x − ∂u/∂y) of the six-node field
            let mut g = [0.0; 18];
            for a in 0..6 {
                for q in 0..18 {
                    g[q] -= -0.5 * dy[a] * tm[(2 * a) * 18 + q] + 0.5 * dx[a] * tm[(2 * a + 1) * 18 + q];
                }
            }
            for a in 0..3 {
                g[6 * a + 5] += 1.0 / 3.0;
            }
            let kd = DRILL * sec.gt * t.area;
            for i in 0..18 {
                for j in 0..18 {
                    k[i * 18 + j] += kd * g[i] * g[j];
                }
            }
            (g, kd)
        };
        let k = congruent(&k, &link(&r, &off));
        Shell { k, r, tri: t, tm, sb, off, moff: sec.off, c, gd, kd }
    }

    /// The corners' freedoms in world axes (18) → local freedoms at the middle corners.
    pub fn local(&self, w: &[f64]) -> [f64; 18] {
        let mut q = [0.0; 18];
        for c in 0..3 {
            let th = [w[6 * c + 3], w[6 * c + 4], w[6 * c + 5]];
            let tu = cross(th, self.off[c]);
            let u = [w[6 * c] + tu[0], w[6 * c + 1] + tu[1], w[6 * c + 2] + tu[2]];
            for i in 0..3 {
                q[6 * c + i] = self.r[3 * i] * u[0] + self.r[3 * i + 1] * u[1] + self.r[3 * i + 2] * u[2];
                q[6 * c + 3 + i] = self.r[3 * i] * th[0] + self.r[3 * i + 1] * th[1] + self.r[3 * i + 2] * th[2];
            }
        }
        q
    }

    /// [ε_x ε_y γ_xy κ_x κ_y κ_xy] at area coordinates L, with ε on the surface the section was given about (the face):
    /// ε(z) = ε + z·κ for z from that surface along the normal.
    pub fn strains(&self, l: [f64; 3], q: &[f64; 18]) -> [f64; 6] {
        let g = strain_op(&self.tri, &self.tm, &self.sb, l);
        let mut s = [0.0; 6];
        for r in 0..6 {
            let mut v = 0.0;
            for j in 0..18 {
                v += g[r * 18 + j] * q[j];
            }
            s[r] = v;
        }
        // from the middle to the given surface, which lies −off from it
        for r in 0..3 {
            s[r] -= self.moff * s[3 + r];
        }
        s
    }

    /// The 18 × 18 geometric stiffness (world freedoms at the corners given) of the triangle carrying in-plane forces
    /// N = (N_x, N_y, N_xy) per width: ∫ ∇wᵀ N ∇w with the DKT's own slopes, plus the in-plane moves' share from their
    /// linear field.
    pub fn kg(&self, n: [f64; 3]) -> Vec<f64> {
        let mut kg = vec![0.0; 324];
        let [nx, ny, nxy] = n;
        for [l1, l2, l3, w] in GAUSS6 {
            let n6v = n6([l1, l2, l3]);
            let mut s = [0.0; 18];
            for a in 0..6 {
                for c in 0..2 {
                    for q in 0..9 {
                        s[c * 9 + q] += n6v[a] * self.sb[(2 * a + c) * 9 + q];
                    }
                }
            }
            let wa = w * self.tri.area;
            for i in 0..9 {
                for j in 0..9 {
                    let v = s[i] * (nx * s[j] + nxy * s[9 + j]) + s[9 + i] * (nxy * s[j] + ny * s[9 + j]);
                    kg[BEND[i] * 18 + BEND[j]] += wa * v;
                }
            }
        }
        let t = &self.tri;
        for comp in 0..2 {
            for a in 0..3 {
                for b in 0..3 {
                    let v = t.area * (t.bx[a] * (nx * t.bx[b] + nxy * t.by[b]) + t.by[a] * (nxy * t.bx[b] + ny * t.by[b]));
                    kg[(6 * a + comp) * 18 + 6 * b + comp] += v;
                }
            }
        }
        congruent(&kg, &link(&self.r, &self.off))
    }

    /// The DKT's slopes (∂w/∂x, ∂w/∂y) at area coordinates l over the 18 local freedoms (2 × 18), as kg() takes them.
    fn slopes(&self, l: [f64; 3]) -> [f64; 36] {
        let n6v = n6(l);
        let mut s = [0.0; 36];
        for a in 0..6 {
            for c in 0..2 {
                for q in 0..9 {
                    s[c * 18 + BEND[q]] += n6v[a] * self.sb[(2 * a + c) * 9 + q];
                }
            }
        }
        s
    }

    /// The in-plane moves' gradients from their linear (corner) field, [∂u/∂x, ∂u/∂y, ∂v/∂x, ∂v/∂y], at local
    /// freedoms q, as kg() takes them.
    fn grads(&self, q: &[f64; 18]) -> [f64; 4] {
        let t = &self.tri;
        let mut g = [0.0; 4];
        for a in 0..3 {
            g[0] += t.bx[a] * q[6 * a];
            g[1] += t.by[a] * q[6 * a];
            g[2] += t.bx[a] * q[6 * a + 1];
            g[3] += t.by[a] * q[6 * a + 1];
        }
        g
    }

    /// The membrane strains' share from the squares of the in-plane gradients g and the slopes s:
    /// ½(u,x² + v,x² + s_x²), ½(u,y² + v,y² + s_y²), u,x·u,y + v,x·v,y + s_x·s_y.
    fn squares(g: &[f64; 4], s: (f64, f64)) -> [f64; 3] {
        [0.5 * (g[0] * g[0] + g[2] * g[2] + s.0 * s.0), 0.5 * (g[1] * g[1] + g[3] * g[3] + s.1 * s.1), g[0] * g[1] + g[2] * g[3] + s.0 * s.1]
    }

    /// The squares' share of the membrane strains at area coordinates l bent by local freedoms q from the triangle
    /// drawn off true by q0 (past the drawn shape's own: that is strain-free), and the slopes at q + q0.
    fn squares_at(&self, sl: &[f64; 36], gt: &[f64; 4], g0: &[f64; 4], qt: &[f64; 18], q0: &[f64; 18]) -> ([f64; 3], (f64, f64)) {
        let row = |r: usize, v: &[f64; 18]| -> f64 {
            let mut x = 0.0;
            for j in 0..18 {
                x += sl[r * 18 + j] * v[j];
            }
            x
        };
        let (st, s0) = ((row(0, qt), row(1, qt)), (row(0, q0), row(1, q0)));
        let (a, b) = (Self::squares(gt, st), Self::squares(g0, s0));
        ([a[0] - b[0], a[1] - b[1], a[2] - b[2]], st)
    }

    /// Bent far: the corners' forces (world freedoms at the corners given, 18) at the movements w of the triangle as
    /// drawn off true by w0 (both world, at the corners given; the drawn shape strain-free), and with want_k their
    /// tangent (18 × 18). Von Kármán's strains in the triangle's own plane: the membrane's takes half the squares of
    /// the slopes (the DKT's own) and of the in-plane moves' gradients (from their linear field), as kg() takes them,
    /// so where nothing has moved the tangent is k, and under in-plane forces N it grows by kg(N). Right while the
    /// walls turn moderately (a plate rippled past its buckling load, its slopes a few tenths). On Dunavant's degree-4
    /// rule, which sums k and kg exactly.
    pub fn large(&self, w: &[f64], w0: &[f64], want_k: bool) -> ([f64; 18], Option<Vec<f64>>) {
        let q = self.local(w);
        let q0 = self.local(w0);
        let mut qt = [0.0; 18];
        for i in 0..18 {
            qt[i] = q[i] + q0[i];
        }
        let (gt, g0) = (self.grads(&qt), self.grads(&q0));
        let t = &self.tri;
        let mut f = [0.0; 18];
        let mut k = if want_k { vec![0.0; 324] } else { Vec::new() };
        let mut bm = [0.0; 6 * 18];
        let mut cb = [0.0; 6 * 18];
        for [l1, l2, l3, wq] in GAUSS6 {
            let l = [l1, l2, l3];
            let wa = wq * t.area;
            let g = strain_op(t, &self.tm, &self.sb, l);
            let sl = self.slopes(l);
            // the strains: the linear ones, and the squares' share
            let (sq, st) = self.squares_at(&sl, &gt, &g0, &qt, &q0);
            let mut e = [0.0; 6];
            for r in 0..6 {
                let mut x = 0.0;
                for j in 0..18 {
                    x += g[r * 18 + j] * q[j];
                }
                e[r] = x;
            }
            for r in 0..3 {
                e[r] += sq[r];
            }
            let mut sr = [0.0; 6];
            for r in 0..6 {
                let mut x = 0.0;
                for c in 0..6 {
                    x += self.c[r * 6 + c] * e[c];
                }
                sr[r] = x;
            }
            // the strains' change with each freedom: the linear rows, and the squares' at the shape bent and drawn
            bm.copy_from_slice(&g);
            for j in 0..18 {
                bm[j] += st.0 * sl[j];
                bm[18 + j] += st.1 * sl[18 + j];
                bm[36 + j] += st.0 * sl[18 + j] + st.1 * sl[j];
            }
            for a in 0..3 {
                let (u, v) = (6 * a, 6 * a + 1);
                bm[u] += gt[0] * t.bx[a];
                bm[18 + u] += gt[1] * t.by[a];
                bm[36 + u] += gt[0] * t.by[a] + gt[1] * t.bx[a];
                bm[v] += gt[2] * t.bx[a];
                bm[18 + v] += gt[3] * t.by[a];
                bm[36 + v] += gt[2] * t.by[a] + gt[3] * t.bx[a];
            }
            for i in 0..18 {
                let mut x = 0.0;
                for r in 0..6 {
                    x += bm[r * 18 + i] * sr[r];
                }
                f[i] += wa * x;
            }
            if want_k {
                cb.fill(0.0);
                for r in 0..6 {
                    for c in 0..6 {
                        let cv = self.c[r * 6 + c];
                        if cv == 0.0 {
                            continue;
                        }
                        for j in 0..18 {
                            cb[r * 18 + j] += cv * bm[c * 18 + j];
                        }
                    }
                }
                for r in 0..6 {
                    for i in 0..18 {
                        let bv = bm[r * 18 + i];
                        if bv == 0.0 {
                            continue;
                        }
                        for j in 0..18 {
                            k[i * 18 + j] += wa * bv * cb[r * 18 + j];
                        }
                    }
                }
                // the stresses' own share: kg's, under the in-plane forces here
                let [nx, ny, nxy] = [sr[0], sr[1], sr[2]];
                for i in 0..18 {
                    let (ax, ay) = (sl[i], sl[18 + i]);
                    if ax == 0.0 && ay == 0.0 {
                        continue;
                    }
                    let (px, py) = (nx * ax + nxy * ay, nxy * ax + ny * ay);
                    for j in 0..18 {
                        k[i * 18 + j] += wa * (px * sl[j] + py * sl[18 + j]);
                    }
                }
                for comp in 0..2 {
                    for a in 0..3 {
                        for b in 0..3 {
                            let v = t.bx[a] * (nx * t.bx[b] + nxy * t.by[b]) + t.by[a] * (nxy * t.bx[b] + ny * t.by[b]);
                            k[(6 * a + comp) * 18 + 6 * b + comp] += wa * v;
                        }
                    }
                }
            }
        }
        // the corners' mean turn held to the membrane's rotation, as k holds it
        let dq: f64 = (0..18).map(|j| self.gd[j] * q[j]).sum();
        for i in 0..18 {
            f[i] += self.kd * self.gd[i] * dq;
        }
        if want_k {
            for i in 0..18 {
                for j in 0..18 {
                    k[i * 18 + j] += self.kd * self.gd[i] * self.gd[j];
                }
            }
        }
        // to the world freedoms at the corners given: Lᵀ·f and Lᵀ·K·L
        let lk = link(&self.r, &self.off);
        let mut fw = [0.0; 18];
        for j in 0..18 {
            let mut x = 0.0;
            for i in 0..18 {
                x += lk[i * 18 + j] * f[i];
            }
            fw[j] = x;
        }
        (fw, if want_k { Some(congruent(&k, &lk)) } else { None })
    }

    /// [ε_x ε_y γ_xy κ_x κ_y κ_xy] at area coordinates l bent far (large()'s strains: the squares' share on the
    /// membrane), at world movements w of the triangle drawn off true by w0, on the surface the section was given
    /// about, as strains() gives them.
    pub fn large_strains(&self, l: [f64; 3], w: &[f64], w0: &[f64]) -> [f64; 6] {
        let q = self.local(w);
        let q0 = self.local(w0);
        let mut qt = [0.0; 18];
        for i in 0..18 {
            qt[i] = q[i] + q0[i];
        }
        let (gt, g0) = (self.grads(&qt), self.grads(&q0));
        let sl = self.slopes(l);
        let (sq, _) = self.squares_at(&sl, &gt, &g0, &qt, &q0);
        let mut s = self.strains(l, &q);
        // the squares' share is the middle surface's stretch, and so the face's too (the shift there is off·κ)
        for r in 0..3 {
            s[r] += sq[r];
        }
        s
    }
}

// Dunavant's degree-4 rule: exact for the quartic integrand of the slopes' geometric stiffness
const GAUSS6: [[f64; 4]; 6] = [
    [0.108103018168070, 0.445948490915965, 0.445948490915965, 0.223381589678011],
    [0.445948490915965, 0.108103018168070, 0.445948490915965, 0.223381589678011],
    [0.445948490915965, 0.445948490915965, 0.108103018168070, 0.223381589678011],
    [0.816847572980459, 0.091576213509771, 0.091576213509771, 0.109951743655322],
    [0.091576213509771, 0.816847572980459, 0.091576213509771, 0.109951743655322],
    [0.091576213509771, 0.091576213509771, 0.816847572980459, 0.109951743655322],
];
