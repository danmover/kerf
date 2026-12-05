use super::*;

/// Iterates until the mass imbalance is `tol` of the flow through (rho·q) and no face velocity moves by more than
/// `tol` of the speed `s` in an iteration, or `max` iterations. Returns the iterations.
pub(super) fn settle(f: &mut Flow, max: usize, tol: f64, q: f64, s: f64) -> usize {
    let mut last = f.u.clone();
    for it in 1..=max {
        let imb = f.iterate();
        let mut moved: f64 = 0.0;
        for a in 0..3 {
            for (x, y) in f.u[a].iter().zip(&last[a]) {
                moved = moved.max((x - y).abs());
            }
            last[a].copy_from_slice(&f.u[a]);
        }
        assert!(imb.is_finite() && moved.is_finite(), "blew up at {it}");
        if it > 10 && imb <= tol * f.rho * q && moved <= tol * s {
            return it;
        }
    }
    max
}

/// A two-dimensional channel (one cell deep between symmetry planes): walls along y at both sides, air set flowing in
/// at speed `speed` through the low x end, out into the surroundings at the high x end. `fluid` cells across, `long`
/// along.
pub(super) fn channel(fluid: usize, long: usize, h: f64, nu: f64, speed: f64, turbulence: Turbulence) -> Flow {
    let n = [long + 2, fluid + 2, 3];
    let mut kind = vec![FLUID; n[0] * n[1] * n[2]];
    for k in 0..n[2] {
        for j in 0..n[1] {
            for i in 0..n[0] {
                let c = i + n[0] * (j + n[1] * k);
                kind[c] = if k != 1 {
                    SLIP
                } else if j == 0 || j == n[1] - 1 {
                    SOLID
                } else if i == 0 {
                    INLET
                } else if i == n[0] - 1 {
                    AMBIENT
                } else {
                    FLUID
                };
            }
        }
    }
    let mut f = Flow::new(n, h, kind, 1.0, nu, turbulence).unwrap();
    for j in 1..n[1] - 1 {
        let face = f.face_below(0, [1, j, 1]);
        assert_eq!(f.held[0][face], SET);
        f.u[0][face] = speed;
    }
    f
}

#[test]
fn a_laminar_channel_settles_to_poiseuille() {
    // Re = U·H/ν = 20: the profile 6U(y/H)(1 − y/H), the pressure falling 12μU/H² along. On the grid, with the walls
    // half a cell from the first faces, the answer is that parabola raised by αh²/4 (α = G/2μ) everywhere, so the
    // pressure falls 12μU/(H² + 2h²): second order, 2(h/H)² below.
    for cells in [8usize, 16] {
        let hgt = 1.0;
        let h = hgt / cells as f64;
        let (speed, nu) = (1.0, 0.05);
        let long = 8 * cells;
        let mut f = channel(cells, long, h, nu, speed, Turbulence::Laminar);
        let its = settle(&mut f, 4000, 1e-9, speed * hgt * h, speed);
        // the profile at 3/4 of the way along, the pressure fall between 1/2 and 3/4
        let (i1, i2) = (long / 2, 3 * long / 4);
        let mid = cells / 2;
        let dp = (f.p[f.cell(i1, mid, 1)] - f.p[f.cell(i2, mid, 1)]) / ((i2 - i1) as f64 * h);
        let exact = 12.0 * nu * speed / (hgt * hgt);
        let grid = 12.0 * nu * speed / (hgt * hgt + 2.0 * h * h);
        let (mut off_exact, mut off_grid): (f64, f64) = (0.0, 0.0);
        for j in 1..=cells {
            let y = (j as f64 - 0.5) * h;
            let face = f.face_below(0, [i2, j, 1]);
            let parabola = |g: f64| g / (2.0 * nu) * y * (hgt - y);
            off_exact = off_exact.max((f.u[0][face] - parabola(exact)).abs() / (1.5 * speed));
            off_grid = off_grid.max((f.u[0][face] - parabola(grid) - grid / (2.0 * nu) * h * h / 4.0).abs() / (1.5 * speed));
        }
        eprintln!(
            "poiseuille {cells} cells: {its} iterations; off Poiseuille: profile {:.3}%, pressure fall {:.3}%; off the grid's own answer: {:.4}%, {:.4}%",
            off_exact * 100.0,
            (dp / exact - 1.0) * 100.0,
            off_grid * 100.0,
            (dp / grid - 1.0) * 100.0
        );
        assert!(off_grid < 2e-3 && (dp / grid - 1.0).abs() < 2e-3, "{off_grid} {dp} {grid}");
        let second = 2.5 * (h / hgt).powi(2);
        assert!(off_exact < second && (dp / exact - 1.0).abs() < second, "{off_exact} {dp} {exact}");
    }
}

#[test]
fn a_lid_driven_cavity_matches_ghia() {
    // Ghia, Ghia and Shin (1982), Re 100: u along the vertical centre line
    let ghia = [
        (0.9766, 0.84123),
        (0.9688, 0.78871),
        (0.9609, 0.73722),
        (0.9531, 0.68717),
        (0.8516, 0.23151),
        (0.7344, 0.00332),
        (0.6172, -0.13641),
        (0.5000, -0.20581),
        (0.4531, -0.21090),
        (0.2813, -0.15662),
        (0.1719, -0.10150),
        (0.1016, -0.06434),
        (0.0703, -0.04775),
        (0.0625, -0.04192),
        (0.0547, -0.03717),
    ];
    let m = 64;
    let n = [m + 2, m + 2, 3];
    let h = 1.0 / m as f64;
    let mut kind = vec![FLUID; n[0] * n[1] * n[2]];
    for k in 0..n[2] {
        for j in 0..n[1] {
            for i in 0..n[0] {
                kind[i + n[0] * (j + n[1] * k)] = if k != 1 {
                    SLIP
                } else if i == 0 || i == n[0] - 1 || j == 0 {
                    SOLID
                } else if j == n[1] - 1 {
                    INLET
                } else {
                    FLUID
                };
            }
        }
    }
    let mut f = Flow::new(n, h, kind, 1.0, 0.01, Turbulence::Laminar).unwrap();
    for i in 2..=m {
        let face = f.face_below(0, [i, m + 1, 1]);
        assert_eq!(f.held[0][face], SET);
        f.u[0][face] = 1.0;
    }
    let its = settle(&mut f, 6000, 1e-8, h, 1.0);
    // u on the faces at x = 1/2, interpolated to Ghia's points
    let at = |y: f64| {
        let s = y / h + 0.5;
        let j = (s.floor() as usize).clamp(1, m - 1);
        let t = s - j as f64;
        let (a, b) = (f.u[0][f.face_below(0, [m / 2 + 1, j, 1])], f.u[0][f.face_below(0, [m / 2 + 1, j + 1, 1])]);
        a + t * (b - a)
    };
    let mut worst: f64 = 0.0;
    for (y, want) in ghia {
        worst = worst.max((at(y) - want).abs());
    }
    eprintln!("cavity: {its} iterations, worst {:.4} of the lid's speed, u min {:.5}", worst, at(0.4531));
    assert!(worst < 0.01, "{worst}");
}

#[test]
fn a_laminar_channel_heated_through_its_walls_reaches_its_nusselt_number() {
    // both walls given the same heat per area: Nu = h·2H/k = 140/17 once developed
    let (speed, nu, cp, pr) = (1.0, 0.05, 1000.0, 0.7);
    let k_air = cp * nu / pr;
    let mut last = 0.0;
    for cells in [8usize, 16] {
        let hgt = 1.0;
        let h = hgt / cells as f64;
        let long = 8 * cells;
        let mut f = channel(cells, long, h, nu, speed, Turbulence::Laminar);
        settle(&mut f, 4000, 1e-9, speed * hgt * h, speed);
        let ks = 100.0;
        let mut heat = heat::Heat::new(f.kind.len(), cp, k_air, ks);
        let qw = 100.0;
        for i in 1..=long {
            for j in [0, cells + 1] {
                heat.q[f.cell(i, j, 1)] = qw * h * h;
            }
        }
        f.ambient = 20.0;
        for j in 0..cells + 2 {
            let c = f.cell(0, j, 1);
            f.t[c] = 20.0;
        }
        f.solve_heat(&mut heat, 1e-12, 200);
        // at 3/4 of the way along: the walls' surface and the air's mixed-mean temperature
        let i = 3 * long / 4;
        let (mut ut, mut us) = (0.0, 0.0);
        for j in 1..=cells {
            let v = f.cell_velocity(f.cell(i, j, 1))[0];
            ut += v * f.t[f.cell(i, j, 1)];
            us += v;
        }
        let tb = ut / us;
        let tw = f.t[f.cell(i, 0, 1)] - qw * 0.5 * h / ks;
        let nusselt = qw * 2.0 * hgt / (k_air * (tw - tb));
        let off = (nusselt * 17.0 / 140.0 - 1.0) * 100.0;
        eprintln!("heated laminar channel {cells} cells: Nu {nusselt:.4} (140/17 {:.4}, {off:+.3}%), {} iterations, residual {:.1e}", 140.0 / 17.0, heat.iterations, heat.residual);
        assert!((nusselt * 17.0 / 140.0 - 1.0).abs() < 4.0 * (h / hgt).powi(2), "{nusselt}");
        last = nusselt;
    }
    let _ = last;
}
