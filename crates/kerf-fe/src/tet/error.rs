//! How far a solve may be from the true one, from how far the elements' own stresses sit from the recovered ones (after
//! Zienkiewicz and Zhu): per element, and over the whole mesh, for the band on its movements.

use super::par;
use super::tet10::{shapes, Tet10, GAUSS};
use crate::pool::Out;

/// σᵀ C⁻¹ σ for a stress σ and the isotropic stiffness C of Young's modulus e and Poisson's ratio nu: twice the strain
/// energy it stores in a unit of volume.
#[inline]
pub fn energy(s: &[f64; 6], e: f64, nu: f64) -> f64 {
    let n = s[0] * s[0] + s[1] * s[1] + s[2] * s[2] - 2.0 * nu * (s[0] * s[1] + s[1] * s[2] + s[2] * s[0]);
    (n + 2.0 * (1.0 + nu) * (s[3] * s[3] + s[4] * s[4] + s[5] * s[5])) / e
}

/// Element k's error and energy: ∫ (σ* − σ)ᵀ C⁻¹ (σ* − σ) and ∫ σ*ᵀ C⁻¹ σ* over it by the four-point rule, σ* the
/// nodes' recovered stresses `s` spread over it by its shape functions and σ its own stress from the movements u.
#[inline]
fn element_error(t: &Tet10, k: usize, u: &[f64], s: &[[f64; 6]]) -> (f64, f64) {
    let q = &t.el[k];
    let (e, nu) = (t.e[k], t.nu[k]);
    let (mut err, mut all) = (0.0, 0.0);
    for l in GAUSS {
        let own = t.stress_at(k, l, u);
        let n = shapes(l);
        let mut d = [0.0; 6];
        let mut r = [0.0; 6];
        for (i, &v) in q.iter().enumerate() {
            let sv = &s[v as usize];
            for c in 0..6 {
                r[c] += n[i] * sv[c];
            }
        }
        for c in 0..6 {
            d[c] = r[c] - own[c];
        }
        err += energy(&d, e, nu);
        all += energy(&r, e, nu);
    }
    (0.25 * t.vol[k] * err, 0.25 * t.vol[k] * all)
}

/// Every element's error and energy (as element_error), on the threads.
pub fn element_errors(t: &Tet10, u: &[f64], s: &[[f64; 6]]) -> (Vec<f64>, Vec<f64>) {
    let ne = t.el.len();
    let mut err: Vec<f64> = Vec::with_capacity(ne);
    let mut all: Vec<f64> = Vec::with_capacity(ne);
    let (eo, ao) = (Out(err.as_mut_ptr()), Out(all.as_mut_ptr()));
    par::ranges(ne, par::BLOCK, &|a, b| {
        for k in a..b {
            let (x, y) = element_error(t, k, u, s);
            // SAFETY: element k's entries, inside the room made
            unsafe {
                eo.at().add(k).write(x);
                ao.at().add(k).write(y);
            }
        }
    });
    // SAFETY: every entry is written
    unsafe {
        err.set_len(ne);
        all.set_len(ne);
    }
    (err, all)
}

/// The whole mesh's error and energy (as element_error, summed over the elements in turn): their ratio is the share by
/// which the solve's strain energy is off, and so about the share by which its movements are.
pub fn energy_error(t: &Tet10, u: &[f64], s: &[[f64; 6]]) -> (f64, f64) {
    let (err, all) = element_errors(t, u, s);
    (err.iter().sum(), all.iter().sum())
}
