//! The law of the wall, for flow on grids too coarse to resolve the thin layer next to a surface (the usual case in
//! electronics cooling and ducts): Spalding's single formula for the velocity from the wall through the buffer layer
//! to the log layer, which gives the shear a wall takes from the speed found a distance from it at any distance; the
//! turbulence model's ω and k production in the cells next to a wall from the same (Menter's automatic wall treatment,
//! which blends the viscous sublayer's ω into the log layer's); and Kader's (1981) temperature profile for the heat a
//! wall gives the air.

/// von Kármán's constant and the log law's intercept: u⁺ = ln(y⁺)/κ + B in the log layer
pub const KAPPA: f64 = 0.41;
pub const B: f64 = 5.2;
/// k-ω's β* (Cμ)
pub const BETA_STAR: f64 = 0.09;
/// the inner layer's ω coefficient (SST's β₁): ω = 6ν/(β₁y²) in the viscous sublayer
pub const BETA1: f64 = 0.075;
/// turbulent Prandtl number
pub const PR_T: f64 = 0.85;

/// Spalding: y⁺ for a u⁺
pub fn spalding_y(up: f64) -> f64 {
    let ku = KAPPA * up;
    up + (-KAPPA * B).exp() * (ku.exp() - 1.0 - ku - ku * ku / 2.0 - ku * ku * ku / 6.0)
}

/// dy⁺/du⁺ − 1 on Spalding's profile: the eddy viscosity over the molecular one there
pub fn spalding_nut(up: f64) -> f64 {
    let ku = KAPPA * up;
    KAPPA * (-KAPPA * B).exp() * (ku.exp() - 1.0 - ku - ku * ku / 2.0)
}

/// the table of u⁺ against ln(re) (u_plus): its first and last ln(re) and its points
const TABLE_X0: f64 = -12.0;
const TABLE_X1: f64 = 26.0;
const TABLE_N: usize = 4096;

fn table() -> &'static [f64] {
    static T: std::sync::OnceLock<Vec<f64>> = std::sync::OnceLock::new();
    T.get_or_init(|| (0..TABLE_N).map(|i| u_plus_newton((TABLE_X0 + (TABLE_X1 - TABLE_X0) * i as f64 / (TABLE_N - 1) as f64).exp())).collect())
}

/// u⁺ where the speed u is found a distance y from the wall, from the local Reynolds number re = u·y/ν = u⁺·y⁺: from a
/// table against ln(re) (to a few parts in 10⁶), then a Newton step on Spalding's formula (to a part in 10¹¹ or so).
/// Deep in the sublayer it is √re.
pub fn u_plus(re: f64) -> f64 {
    if re.is_nan() || re <= 0.0 {
        return 0.0;
    }
    let x = re.ln();
    if x < TABLE_X0 {
        return re.sqrt();
    }
    if !(x < TABLE_X1) {
        return u_plus_newton(re);
    }
    let at = (x - TABLE_X0) * ((TABLE_N - 1) as f64 / (TABLE_X1 - TABLE_X0));
    let i = (at as usize).min(TABLE_N - 2);
    let t = table();
    let up = t[i] + (at - i as f64) * (t[i + 1] - t[i]);
    // one Newton step: re = u⁺·y⁺(u⁺)
    let ku = KAPPA * up;
    let e = (-KAPPA * B).exp() * ku.exp();
    let c = (-KAPPA * B).exp();
    let yp = up + e - c * (1.0 + ku + ku * ku / 2.0 + ku * ku * ku / 6.0);
    let nt = KAPPA * (e - c * (1.0 + ku + ku * ku / 2.0));
    (up - (up * yp - re) / (yp + up * (1.0 + nt))).max(1e-9)
}

/// u⁺ for a local Reynolds number re by Newton on Spalding's formula alone, from the sublayer's or the log layer's
/// answer, to a part in 10¹³.
fn u_plus_newton(re: f64) -> f64 {
    if re.is_nan() || re <= 0.0 {
        return 0.0;
    }
    // a first guess: the sublayer's u⁺ = √re, or the log law's (u⁺ ≈ ln(re/u⁺)/κ + B, two passes)
    let mut up = if re < 100.0 {
        re.sqrt()
    } else {
        let mut g = 20.0f64;
        for _ in 0..3 {
            g = ((re / g).ln() / KAPPA + B).max(1.0);
        }
        g
    };
    for _ in 0..40 {
        let yp = spalding_y(up);
        let f = up * yp - re;
        let df = yp + up * (1.0 + spalding_nut(up));
        let next = (up - f / df).max(1e-9);
        if (next - up).abs() <= 1e-13 * up.max(1.0) {
            return next;
        }
        up = next;
    }
    up
}

/// The friction velocity u_τ (m/s) where the speed u (m/s) parallel to a wall is found y (m) from it, ν in m²/s.
pub fn u_tau(u: f64, y: f64, nu: f64) -> f64 {
    let u = u.abs();
    let re = u * y / nu;
    if re < 1e-9 {
        return (nu * u / y).sqrt();
    }
    u / u_plus(re)
}

/// Shear on a wall per unit speed, τw/u (Pa·s/m), for the speed u parallel to it found y from it: ρ·u_τ²/u. Laminar it
/// is μ/y, the straight-line profile; in the log layer it grows with the speed.
pub fn shear_coeff(u: f64, y: f64, nu: f64, rho: f64) -> f64 {
    let ua = u.abs();
    let re = ua * y / nu;
    if re < 1e-6 {
        return rho * nu / y;
    }
    let up = u_plus(re);
    rho * ua / (up * up)
}

/// ω in a cell whose centre is y from a wall with friction velocity u_τ: the sublayer's 6ν/(β₁y²) and the log layer's
/// u_τ/(√β*·κ·y), blended as √(ω_vis² + ω_log²) (Menter's automatic wall treatment).
pub fn omega_wall(utau: f64, y: f64, nu: f64) -> f64 {
    let vis = 6.0 * nu / (BETA1 * y * y);
    let log = utau / (BETA_STAR.sqrt() * KAPPA * y);
    (vis * vis + log * log).sqrt()
}

/// The velocity gradient dU/dy (1/s) where the speed u parallel to a wall is found y from it: (u_τ²/ν)·du⁺/dy⁺ on
/// Spalding's profile, u/y in the sublayer and u_τ/(κy) in the log layer.
pub fn wall_gradient(u: f64, y: f64, nu: f64) -> f64 {
    let ua = u.abs();
    let re = ua * y / nu;
    if re < 1e-9 {
        return ua / y;
    }
    let up = u_plus(re);
    let ut = ua / up;
    ut * ut / nu / (1.0 + spalding_nut(up))
}

/// The production of k (m²/s³) where the speed u parallel to a wall is found y from it: the turbulent part of the
/// shear times the velocity gradient, ν_t·(dU/dy)², both from Spalding's profile (nothing in the sublayer, u_τ³/(κy)
/// in the log layer).
pub fn wall_production(u: f64, y: f64, nu: f64) -> f64 {
    let ua = u.abs();
    let re = ua * y / nu;
    if re < 1e-9 {
        return 0.0;
    }
    let up = u_plus(re);
    let ut = ua / up;
    let nt = spalding_nut(up);
    let dudy = ut * ut / nu / (1.0 + nt);
    nu * nt * dudy * dudy
}

/// Kader's β for a Prandtl number
fn kader_beta(pr: f64) -> f64 {
    (3.85 * pr.cbrt() - 1.3).powi(2) + 2.12 * pr.ln()
}

/// Kader's T⁺ at a y⁺ (molecular Prandtl number pr)
pub fn t_plus(yp: f64, pr: f64) -> f64 {
    let g = 0.01 * (pr * yp).powi(4) / (1.0 + 5.0 * pr.powi(3) * yp);
    pr * yp * (-g).exp() + (2.12 * (1.0 + yp).ln() + kader_beta(pr)) * if g > 0.0 { (-1.0 / g).exp() } else { 0.0 }
}

/// Film coefficient (W/(m²·K)) between a wall and the air in the cell next to it, with speed u (m/s) parallel to the
/// wall at distance y (m): ρ·cp·u_τ/T⁺. With no flow it is the air's conduction across y, k/y.
pub fn film(u: f64, y: f64, nu: f64, rho: f64, cp: f64, pr: f64) -> f64 {
    let k = rho * cp * nu / pr;
    let re = u.abs() * y / nu;
    if re < 1e-6 {
        return k / y;
    }
    let ut = u_tau(u, y, nu);
    let yp = y * ut / nu;
    let tp = t_plus(yp, pr);
    (rho * cp * ut / tp.max(1e-9)).min(1e9).max(k / y)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spalding_goes_from_the_sublayer_to_the_log_law() {
        // the sublayer: u⁺ = y⁺
        let up = u_plus(1.0);
        assert!((up - 1.0).abs() < 1e-3, "{up}");
        // the log layer, y⁺ = 1000: u⁺ = ln(1000)/κ + B
        let want = (1000.0f64).ln() / KAPPA + B;
        let up = u_plus(1000.0 * want);
        assert!((up - want).abs() < 0.02 * want, "{up} {want}");
        // the Newton answer satisfies the formula
        for re in [1e-3, 0.5, 3.0, 40.0, 900.0, 1e5, 1e8] {
            let up = u_plus(re);
            assert!((up * spalding_y(up) / re - 1.0).abs() < 1e-10, "{re}");
        }
    }

    #[test]
    fn the_table_and_a_newton_step_give_newtons_answer() {
        let mut worst: f64 = 0.0;
        for i in 0..20000 {
            let re = (-14.0 + 42.0 * i as f64 / 19999.0f64).exp();
            worst = worst.max((u_plus(re) / u_plus_newton(re) - 1.0).abs());
        }
        assert!(worst < 1e-10, "{worst}");
    }

    #[test]
    fn the_wall_omega_and_production_follow_their_layers() {
        let nu = 1.5e-5;
        // deep in the sublayer the viscous ω rules, in the log layer the log one
        let w = omega_wall(0.01, 1e-6, nu);
        assert!((w / (6.0 * nu / (BETA1 * 1e-12)) - 1.0).abs() < 1e-3);
        let w = omega_wall(1.0, 0.01, nu);
        assert!((w / (1.0 / (BETA_STAR.sqrt() * KAPPA * 0.01)) - 1.0).abs() < 1e-3);
        // production in the log layer: u_τ³/(κy) (y⁺ = 1000: Spalding's formula comes to the log law slowly, its
        // slope still 4% off it at y⁺ = 200)
        let (y, ut) = (0.01, 1.5);
        let yp = y * ut / nu;
        let u = ut * (yp.ln() / KAPPA + B);
        let p = wall_production(u, y, nu);
        assert!((p / (ut.powi(3) / (KAPPA * y)) - 1.0).abs() < 0.03, "{p}");
    }
}
