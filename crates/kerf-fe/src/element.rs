//! The one finite element every voxel shares: an 8-node hexahedron with incompatible bending modes (Wilson-Taylor,
//! as in Abaqus C3D8I), built as src/analysis/fe/element.ts builds it, in the same order, so the two agree to the
//! last bit. Plain trilinear bricks lock in bending; the extra modes, condensed out, let one element bend.
//!
//! Matrices are for a box of the given side lengths with E = 1: a voxel of stiffness E·fill uses K × E·fill. Dof
//! order: corner a = dx + 2·dy + 4·dz (0..7), then x, y, z. Voigt order xx, yy, zz, xy, yz, zx, engineering shear.

/// The element's stiffness, 24×24 row by row, and its diagonal.
#[derive(Clone, Debug)]
pub struct Element {
    pub k: Vec<f64>,
    pub diag: Vec<f64>,
}

/// Natural coordinates (±1) of corner a.
pub const fn corner(a: usize) -> [f64; 3] {
    [if a & 1 != 0 { 1.0 } else { -1.0 }, if a & 2 != 0 { 1.0 } else { -1.0 }, if a & 4 != 0 { 1.0 } else { -1.0 }]
}

/// The isotropic constitutive matrix for E = 1, 6×6.
pub fn constitutive(nu: f64) -> [f64; 36] {
    let lam = nu / ((1.0 + nu) * (1.0 - 2.0 * nu));
    let mu = 1.0 / (2.0 * (1.0 + nu));
    let mut d = [0.0; 36];
    for i in 0..3 {
        for j in 0..3 {
            d[i * 6 + j] = lam;
        }
        d[i * 6 + i] = lam + 2.0 * mu;
        d[(i + 3) * 6 + i + 3] = mu;
    }
    d
}

/// A 6×(3n) strain-displacement block from n gradient vectors.
fn b_block(grads: &[[f64; 3]]) -> Vec<f64> {
    let cols = 3 * grads.len();
    let mut b = vec![0.0; 6 * cols];
    for (a, &[gx, gy, gz]) in grads.iter().enumerate() {
        let c = 3 * a;
        b[c] = gx;
        b[cols + c + 1] = gy;
        b[2 * cols + c + 2] = gz;
        b[3 * cols + c] = gy;
        b[3 * cols + c + 1] = gx;
        b[4 * cols + c + 1] = gz;
        b[4 * cols + c + 2] = gy;
        b[5 * cols + c] = gz;
        b[5 * cols + c + 2] = gx;
    }
    b
}

/// Physical gradients of the 8 shape functions at (ξ, η, ζ) in a box with sides (sx, sy, sz).
fn shape_grads(xi: f64, eta: f64, zeta: f64, sx: f64, sy: f64, sz: f64) -> Vec<[f64; 3]> {
    (0..8)
        .map(|n| {
            let [a, b, c] = corner(n);
            [(2.0 / sx) * 0.125 * a * (1.0 + eta * b) * (1.0 + zeta * c), (2.0 / sy) * 0.125 * b * (1.0 + xi * a) * (1.0 + zeta * c), (2.0 / sz) * 0.125 * c * (1.0 + xi * a) * (1.0 + eta * b)]
        })
        .collect()
}

/// Gradients of the incompatible modes 1-ξ², 1-η², 1-ζ².
fn bubble_grads(xi: f64, eta: f64, zeta: f64, sx: f64, sy: f64, sz: f64) -> Vec<[f64; 3]> {
    vec![[(-4.0 * xi) / sx, 0.0, 0.0], [0.0, (-4.0 * eta) / sy, 0.0], [0.0, 0.0, (-4.0 * zeta) / sz]]
}

/// C (r×c) += s · Aᵀ (k×r) · M (k×k) · B (k×c), all row by row.
#[allow(clippy::too_many_arguments)]
fn add_at_m_b(cm: &mut [f64], am: &[f64], m: &[f64], bm: &[f64], k: usize, r: usize, c: usize, s: f64) {
    let mut mb = vec![0.0; k * c];
    for i in 0..k {
        for j in 0..c {
            let mut t = 0.0;
            for l in 0..k {
                t += m[i * k + l] * bm[l * c + j];
            }
            mb[i * c + j] = t;
        }
    }
    for i in 0..r {
        for j in 0..c {
            let mut t = 0.0;
            for l in 0..k {
                t += am[l * r + i] * mb[l * c + j];
            }
            cm[i * c + j] += s * t;
        }
    }
}

/// The inverse of a small dense matrix by Gauss-Jordan elimination with partial pivoting.
pub fn invert(m: &[f64], n: usize) -> Vec<f64> {
    let mut a = m.to_vec();
    let mut inv = vec![0.0; n * n];
    for i in 0..n {
        inv[i * n + i] = 1.0;
    }
    for col in 0..n {
        let mut piv = col;
        for r in col + 1..n {
            if a[r * n + col].abs() > a[piv * n + col].abs() {
                piv = r;
            }
        }
        if piv != col {
            for j in 0..n {
                a.swap(col * n + j, piv * n + j);
                inv.swap(col * n + j, piv * n + j);
            }
        }
        let d = a[col * n + col];
        for j in 0..n {
            a[col * n + j] /= d;
            inv[col * n + j] /= d;
        }
        for r in 0..n {
            if r == col {
                continue;
            }
            let f = a[r * n + col];
            if f == 0.0 {
                continue;
            }
            for j in 0..n {
                a[r * n + j] -= f * a[col * n + j];
                inv[r * n + j] -= f * inv[col * n + j];
            }
        }
    }
    inv
}

/// Poisson's ratio as the element is built for it: held to 0..0.49 and rounded to thousandths (as JavaScript's
/// Math.round does, halves up).
pub fn rounded_nu(nu: f64) -> f64 {
    (nu.clamp(0.0, 0.49) * 1000.0 + 0.5).floor() / 1000.0
}

/// The isotropic element for Poisson's ratio `nu` (rounded as `rounded_nu`) in a box with sides (sx, sy, sz).
pub fn element(nu: f64, sx: f64, sy: f64, sz: f64) -> Element {
    element_for(&constitutive(rounded_nu(nu)), sx, sy, sz)
}

/// The element for any constitutive matrix (6×6, Voigt order, engineering shear).
pub fn element_for(d: &[f64; 36], sx: f64, sy: f64, sz: f64) -> Element {
    let g = 1.0 / 3f64.sqrt();
    let det_j = (sx * sy * sz) / 8.0;
    let mut kuu = vec![0.0; 24 * 24];
    let mut kua = vec![0.0; 24 * 9];
    let mut kaa = vec![0.0; 9 * 9];
    for n in 0..8 {
        let [a, b, c] = corner(n);
        let (xi, eta, zeta) = (a * g, b * g, c * g);
        let bu = b_block(&shape_grads(xi, eta, zeta, sx, sy, sz));
        let ba = b_block(&bubble_grads(xi, eta, zeta, sx, sy, sz));
        // Gauss weights are 1
        add_at_m_b(&mut kuu, &bu, d, &bu, 6, 24, 24, det_j);
        add_at_m_b(&mut kua, &bu, d, &ba, 6, 24, 9, det_j);
        add_at_m_b(&mut kaa, &ba, d, &ba, 6, 9, 9, det_j);
    }
    let kaa_inv = invert(&kaa, 9);
    // A = -Kaa⁻¹ Kau (9×24): the incompatible modes' amplitudes from the corners' movements
    let mut am = vec![0.0; 9 * 24];
    for i in 0..9 {
        for j in 0..24 {
            let mut t = 0.0;
            for l in 0..9 {
                t += kaa_inv[i * 9 + l] * kua[j * 9 + l];
            }
            am[i * 24 + j] = -t;
        }
    }
    // K = Kuu + Kua A
    let mut k = kuu;
    for i in 0..24 {
        for j in 0..24 {
            let mut t = 0.0;
            for l in 0..9 {
                t += kua[i * 9 + l] * am[l * 24 + j];
            }
            k[i * 24 + j] += t;
        }
    }
    // round-off made symmetric
    for i in 0..24 {
        for j in i + 1..24 {
            let m = 0.5 * (k[i * 24 + j] + k[j * 24 + i]);
            k[i * 24 + j] = m;
            k[j * 24 + i] = m;
        }
    }
    let diag = (0..24).map(|i| k[i * 24 + i]).collect();
    Element { k, diag }
}

/// The element matrix k (24×24, row by row, corner a = dx + 2dy + 4dz with xyz each) in the basis of the box's mirror
/// symmetries: for a component c and a sign pattern p over the corners (−1 at corner a where p·a has an odd number of
/// bits), the basis vector is ±1 on component c of every corner. Mirroring the box in x, y or z maps the element to
/// itself, so k only couples basis vectors that mirror alike, and those come in eight threes: block l (0..8) joins
/// (c, l ^ 2^c) for c = x, y, z. The blocks are 3×3, row by row, block l at 9l, with the 1/64 of the transform there
/// and back folded in; each entry is the sum over a then b of sign·sign·k, in that order (as element.ts elementBlocks
/// sums it). None when k couples anything else by more than 1e-12 of its largest coupling (a material whose own axes
/// slant to the box's), as then the blocks would not give k.
pub fn blocks(k: &[f64]) -> Option<[f64; 72]> {
    let sgn = |p: usize, a: usize| if (p & a).count_ones() & 1 == 1 { -1.0 } else { 1.0 };
    let mut m = [0.0; 72];
    let (mut inside, mut outside) = (0.0f64, 0.0f64);
    for r in 0..3 {
        for c in 0..3 {
            for pr in 0..8 {
                for pc in 0..8 {
                    let mut s = 0.0;
                    for a in 0..8 {
                        for b in 0..8 {
                            s += sgn(pr, a) * sgn(pc, b) * k[24 * (3 * a + r) + 3 * b + c];
                        }
                    }
                    if pr ^ (1 << r) == pc ^ (1 << c) {
                        m[9 * (pr ^ (1 << r)) + 3 * r + c] = s / 64.0;
                        inside = inside.max(s.abs());
                    } else {
                        outside = outside.max(s.abs());
                    }
                }
            }
        }
    }
    (outside <= 1e-12 * inside).then_some(m)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rigid_motions_cost_nothing_and_k_is_symmetric() {
        let e = element(0.3, 1.0, 2.0, 0.5);
        for i in 0..24 {
            for j in 0..24 {
                assert_eq!(e.k[i * 24 + j], e.k[j * 24 + i]);
            }
        }
        // a shift along x and a small turn about z move no force
        let mut shift = [0.0; 24];
        let mut turn = [0.0; 24];
        for a in 0..8 {
            let [x, y, _] = corner(a);
            shift[3 * a] = 1.0;
            turn[3 * a] = -y * 1.0;
            turn[3 * a + 1] = x * 0.5;
        }
        let scale = e.diag.iter().cloned().fold(0.0, f64::max);
        for u in [shift, turn] {
            for i in 0..24 {
                let f: f64 = (0..24).map(|j| e.k[i * 24 + j] * u[j]).sum();
                assert!(f.abs() < 1e-12 * scale, "row {i}: {f}");
            }
        }
    }

    #[test]
    fn the_blocks_give_the_element_matrix() {
        for (nu, sx, sy, sz) in [(0.3, 1.0, 1.0, 1.0), (0.33, 1.5, 1.0, 0.75), (0.45, 0.2, 3.0, 1.0)] {
            let e = element(nu, sx, sy, sz);
            let m = blocks(&e.k).expect("an isotropic box is mirror symmetric");
            let big = e.k.iter().fold(0.0f64, |a, &v| a.max(v.abs()));
            // k u for each unit u, through the blocks, against k's column
            for j in 0..24 {
                let mut u = [0.0; 24];
                u[j] = 1.0;
                let mut t = [0.0; 24];
                crate::grid::fac(&m, &u, &mut t);
                for i in 0..24 {
                    assert!((t[i] - e.k[24 * i + j]).abs() < 1e-14 * big, "{nu} {sx}×{sy}×{sz}: ({i}, {j}) {} against {}", t[i], e.k[24 * i + j]);
                }
            }
        }
        // a material whose stiff axis slants to the box's couples the threes: no blocks
        let mut d = constitutive(0.3);
        d[3] = 0.2;
        d[18] = 0.2;
        assert!(blocks(&element_for(&d, 1.0, 1.0, 1.0).k).is_none());
    }

    #[test]
    fn halves_round_up_as_javascript_does() {
        assert_eq!(rounded_nu(0.2995), 0.3);
        assert_eq!(rounded_nu(0.7), 0.49);
        assert_eq!(rounded_nu(-1.0), 0.0);
    }
}
