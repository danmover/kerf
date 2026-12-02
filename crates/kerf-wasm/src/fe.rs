//! The finite element core (crates/kerf-fe) for today's app: a voxel model's multigrid hierarchy kept under a handle,
//! and its solve run a few iterations at a time, so the worker can report progress and stop between them.

use std::cell::RefCell;

use kerf_fe::grid::{apply_k, make_level, Classes, Level, Springs};
use kerf_fe::solve::{build_hierarchy, precondition, restiffen, with_fine, Hierarchy, Pcg};

struct Model {
    h: Hierarchy,
    nu: f64,
    pcg: Option<Pcg>,
}

thread_local! {
    static MODELS: RefCell<Vec<Option<Model>>> = const { RefCell::new(Vec::new()) };
}

fn with_model<T>(handle: u32, f: impl FnOnce(&mut Model) -> T) -> Option<T> {
    MODELS.with(|all| all.borrow_mut().get_mut(handle as usize).and_then(|m| m.as_mut()).map(f))
}

/// The fine level from what the page passes (see fe_new).
unsafe fn fine_level(head: *const f64, dense: *const f64, bc: *const u8, cls: *const u8, mats: *const f64, spr_node: *const u32, spr_k: *const f64) -> (Level, f64, usize) {
    let h = std::slice::from_raw_parts(head, 10);
    let (nx, ny, nz) = (h[0] as usize, h[1] as usize, h[2] as usize);
    let dims = [h[3], h[4], h[5]];
    let nu = h[6];
    let n_mats = h[7] as usize;
    let n_springs = h[8] as usize;
    let smooth = h[9] as usize;
    let cells = nx * ny * nz;
    let nn = (nx + 1) * (ny + 1) * (nz + 1);
    let dense = std::slice::from_raw_parts(dense, cells).to_vec();
    let bc = std::slice::from_raw_parts(bc, 3 * nn).to_vec();
    let classes = if cls.is_null() {
        None
    } else {
        let m = std::slice::from_raw_parts(mats, 600 * n_mats);
        Some(Classes { cls: std::slice::from_raw_parts(cls, cells), mats: (0..n_mats).map(|c| (m[600 * c..600 * c + 576].to_vec(), m[600 * c + 576..600 * c + 600].to_vec())).collect() })
    };
    let springs = if n_springs == 0 {
        None
    } else {
        Some(Springs { node: std::slice::from_raw_parts(spr_node, n_springs).to_vec(), k: std::slice::from_raw_parts(spr_k, 6 * n_springs).to_vec() })
    };
    (make_level(nx, ny, nz, dims, nu, dense, bc, [0, 0, 0], classes, springs), nu, smooth)
}

/// A model's hierarchy: its fine level, then a coarser level for each merge in `shifts` (3 numbers each: 1 where cells
/// merge in pairs along that axis), the coarsest factored. `head` holds 10 numbers: cells along x, y and z, their
/// sides (mm), Poisson's ratio, how many element classes, how many springs, and the smoothing steps. `dense` is
/// E·fill of every cell, `bc` 1 for each held dof; `cls` each cell's class (0 isotropic, c ≥ 1 for mats[c − 1]) or
/// null, `mats` 600 numbers a class (its 24×24 element matrix, then its diagonal); `spr_node` and `spr_k` (6 each,
/// xx yy zz xy yz zx) the springs to the ground. Returns a handle.
///
/// # Safety
/// Each pointer is to as many numbers as `head` says (or null where it says none).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn fe_new(head: *const f64, dense: *const f64, bc: *const u8, cls: *const u8, mats: *const f64, spr_node: *const u32, spr_k: *const f64, shifts: *const u32, n_shifts: usize) -> u32 {
    let (fine, nu, smooth) = fine_level(head, dense, bc, cls, mats, spr_node, spr_k);
    let s = std::slice::from_raw_parts(shifts, 3 * n_shifts);
    let shifts: Vec<[u32; 3]> = s.chunks(3).map(|c| [c[0], c[1], c[2]]).collect();
    let model = Model { h: build_hierarchy(fine, &shifts, nu, smooth), nu, pcg: None };
    MODELS.with(|all| {
        let mut all = all.borrow_mut();
        match all.iter().position(|slot| slot.is_none()) {
            Some(i) => {
                all[i] = Some(model);
                i as u32
            }
            None => {
                all.push(Some(model));
                all.len() as u32 - 1
            }
        }
    })
}

/// A new fine level over the same cells, supports and springs (its elements' matrices changed: contacts that slide
/// or part), with the coarser levels kept (withFine). Arguments as fe_new's. Returns 1, or 0 for no such model.
///
/// # Safety
/// As fe_new.
#[no_mangle]
pub unsafe extern "C" fn fe_with_fine(handle: u32, head: *const f64, dense: *const f64, bc: *const u8, cls: *const u8, mats: *const f64, spr_node: *const u32, spr_k: *const f64) -> u32 {
    let (fine, _, _) = fine_level(head, dense, bc, cls, mats, spr_node, spr_k);
    MODELS.with(|all| {
        let mut all = all.borrow_mut();
        let Some(slot) = all.get_mut(handle as usize) else { return 0 };
        let Some(m) = slot.take() else { return 0 };
        *slot = Some(Model { h: with_fine(m.h, fine, m.nu), nu: m.nu, pcg: None });
        1
    })
}

/// New stiffnesses for the same cells in use (restiffen); `refresh` 1 redoes the damping and the coarse factor.
///
/// # Safety
/// `dense` holds a number for every fine cell.
#[no_mangle]
pub unsafe extern "C" fn fe_restiffen(handle: u32, dense: *const f64, refresh: u32) -> u32 {
    with_model(handle, |m| {
        let n = m.h.levels[0].dense.len();
        restiffen(&mut m.h, std::slice::from_raw_parts(dense, n), refresh != 0);
        m.pcg = None;
        1
    })
    .unwrap_or(0)
}

/// y = K x on the fine level (held dofs zeroed when `masked`).
///
/// # Safety
/// `x` and `y` hold a number for every dof of the fine level.
#[no_mangle]
pub unsafe extern "C" fn fe_apply_k(handle: u32, x: *const f64, y: *mut f64, masked: u32) -> u32 {
    with_model(handle, |m| {
        let l = &m.h.levels[0];
        let n = l.dofs();
        apply_k(l, std::slice::from_raw_parts(x, n), std::slice::from_raw_parts_mut(y, n), masked != 0);
        1
    })
    .unwrap_or(0)
}

/// out ≈ K⁻¹ r by one V-cycle (the preconditioner).
///
/// # Safety
/// `r` and `out` hold a number for every dof of the fine level, and do not overlap.
#[no_mangle]
pub unsafe extern "C" fn fe_precondition(handle: u32, r: *const f64, out: *mut f64) -> u32 {
    with_model(handle, |m| {
        let n = m.h.levels[0].dofs();
        precondition(&mut m.h, std::slice::from_raw_parts(r, n), std::slice::from_raw_parts_mut(out, n));
        1
    })
    .unwrap_or(0)
}

/// Starts a solve of K u = f (f zero on dofs that are not free), from x0 when not null.
///
/// # Safety
/// `f` (and `x0` when not null) hold a number for every dof of the fine level.
#[no_mangle]
pub unsafe extern "C" fn fe_pcg_start(handle: u32, f: *const f64, tol: f64, max_iter: u32, x0: *const f64) -> u32 {
    with_model(handle, |m| {
        let n = m.h.levels[0].dofs();
        let x0 = if x0.is_null() { None } else { Some(std::slice::from_raw_parts(x0, n)) };
        m.pcg = Some(Pcg::start(&mut m.h, std::slice::from_raw_parts(f, n), tol, max_iter as usize, x0));
        1
    })
    .unwrap_or(0)
}

/// Up to `n` more iterations of the solve; 1 while it goes on, 0 once it has ended.
#[no_mangle]
pub extern "C" fn fe_pcg_step(handle: u32, n: u32) -> u32 {
    with_model(handle, |m| {
        let Some(p) = m.pcg.as_mut() else { return 0 };
        for _ in 0..n {
            if !p.step(&mut m.h) {
                return 0;
            }
        }
        1
    })
    .unwrap_or(0)
}

/// The solve so far, 4 numbers into `out`: iterations, |r| / |f|, converged (1 or 0), ended (1 or 0); and with `u`
/// not null, the answer so far into it.
///
/// # Safety
/// `out` has room for 4 numbers, `u` (when not null) for every dof of the fine level.
#[no_mangle]
pub unsafe extern "C" fn fe_pcg_state(handle: u32, out: *mut f64, u: *mut f64) -> u32 {
    with_model(handle, |m| {
        let Some(p) = m.pcg.as_ref() else { return 0 };
        std::slice::from_raw_parts_mut(out, 4).copy_from_slice(&[p.iterations as f64, p.residual, p.converged as u32 as f64, p.done as u32 as f64]);
        if !u.is_null() {
            std::slice::from_raw_parts_mut(u, p.u.len()).copy_from_slice(&p.u);
        }
        1
    })
    .unwrap_or(0)
}

/// What the hierarchy is, into `out` (room for 4 + 2 × levels numbers): levels, the fine level's dofs, the coarse
/// factor's unknowns and band width, then each level's damping ω and free dofs.
///
/// # Safety
/// `out` has room for as many numbers as said (16 + 2 levels' worth is always enough: at most 9 levels).
#[no_mangle]
pub unsafe extern "C" fn fe_info(handle: u32, out: *mut f64) -> u32 {
    with_model(handle, |m| {
        let h = &m.h;
        let o = std::slice::from_raw_parts_mut(out, 4 + 2 * h.levels.len());
        o[0] = h.levels.len() as f64;
        o[1] = h.levels[0].dofs() as f64;
        o[2] = h.coarse.n as f64;
        o[3] = h.coarse.bw as f64;
        for (i, l) in h.levels.iter().enumerate() {
            o[4 + 2 * i] = l.omega;
            o[5 + 2 * i] = l.free.iter().filter(|&&f| f != 0).count() as f64;
        }
        1
    })
    .unwrap_or(0)
}

/// Runs the solve on `n` threads from now on, the caller's included (1: on the caller alone, ending any others), and
/// returns how many it has: 1 in the build without threads. Models built before keep the split they were built with.
#[no_mangle]
pub extern "C" fn fe_threads(n: u32) -> u32 {
    kerf_fe::pool::set_threads(n as usize) as u32
}

#[no_mangle]
pub extern "C" fn fe_drop(handle: u32) {
    MODELS.with(|all| {
        if let Some(slot) = all.borrow_mut().get_mut(handle as usize) {
            *slot = None;
        }
    });
}

unsafe fn part<'a, T>(at: usize, n: usize) -> &'a [T] {
    std::slice::from_raw_parts(at as *const T, n)
}

unsafe fn part_mut<'a, T>(at: usize, n: usize) -> &'a mut [T] {
    std::slice::from_raw_parts_mut(at as *mut T, n)
}

/// Stress recovery (kerf_fe::stress), on this core's threads. `head` holds 9 numbers: cells along x, y and z, element
/// classes, materials, parts, stresses set on cells, flags (1: thermal strains, 2: loose cells, 4: the cells'
/// stresses wanted, 8: the nodes' moduli wanted, 16: the strain weights wanted), and how many cells' stresses there is
/// room for. `at` holds 26 addresses, 0 where the
/// flags leave one out. In: u (3 a node); active, cls (a byte a cell); owner (i16 a cell); fill, kfac, kprint,
/// sprint (f32 a cell); eth (a cell); loose (a byte a cell); mats (1188 a class: its strains at the Gauss points, 8 ×
/// 144, then D, 36); extrap (64); part_mat (i16 a part); e_mod (a material); adds (7 each: the cell, then the
/// stress). Out: s, e (6 a node); w, strength, we, ee (a node); mat_w (f32 a node); mat, part (i16 a node);
/// cell_list (i32) and cell_stress (6 each), as many as there is room for. Returns 1.
///
/// # Safety
/// Each address is to as many numbers as said, aligned for them, and the outs overlap nothing.
#[no_mangle]
pub unsafe extern "C" fn fe_stress(head: *const f64, at: *const usize) -> u32 {
    use kerf_fe::stress::{recover, Cells, Nodal, Setup, StressMats};
    let h = std::slice::from_raw_parts(head, 9);
    let n = [h[0] as usize, h[1] as usize, h[2] as usize];
    let (n_cls, n_mat, n_part, n_add, flags, room) = (h[3] as usize, h[4] as usize, h[5] as usize, h[6] as usize, h[7] as u32, h[8] as usize);
    let a = std::slice::from_raw_parts(at, 26);
    let cells = n[0] * n[1] * n[2];
    let nn = (n[0] + 1) * (n[1] + 1) * (n[2] + 1);
    let on = |bit: u32| flags & bit != 0;
    let m: &[f64] = part(a[10], 1188 * n_cls);
    let mats: Vec<StressMats> = (0..n_cls).map(|k| StressMats { strain_gauss: m[1188 * k..1188 * k + 1152].to_vec(), d: m[1188 * k + 1152..1188 * k + 1188].to_vec() }).collect();
    let ad: &[f64] = part(a[14], 7 * n_add);
    let adds: Vec<(usize, [f64; 6])> = ad.chunks_exact(7).map(|r| (r[0] as usize, [r[1], r[2], r[3], r[4], r[5], r[6]])).collect();
    let c = Cells {
        n,
        active: part(a[1], cells),
        cls: part(a[2], cells),
        owner: part(a[3], cells),
        fill: part(a[4], cells),
        kfac: part(a[5], cells),
        kprint: part(a[6], cells),
        sprint: part(a[7], cells),
        eth: if on(1) { Some(part(a[8], cells)) } else { None },
        loose: if on(2) { Some(part(a[9], cells)) } else { None },
    };
    let s = Setup { mats: &mats, extrap: part(a[11], 64), part_mat: part(a[12], n_part), e_mod: part(a[13], n_mat), adds: &adds };
    let mut out = Nodal {
        s: part_mut(a[15], 6 * nn),
        e: part_mut(a[16], 6 * nn),
        w: part_mut(a[17], nn),
        strength: part_mut(a[18], nn),
        we: if on(16) { Some(part_mut(a[19], nn)) } else { None },
        ee: if on(8) { Some(part_mut(a[20], nn)) } else { None },
        mat_w: part_mut(a[21], nn),
        mat: part_mut(a[22], nn),
        part: part_mut(a[23], nn),
        cells: if on(4) { Some((part_mut(a[24], room), part_mut(a[25], 6 * room))) } else { None },
    };
    recover(&c, &s, part(a[0], 3 * nn), &mut out);
    1
}
