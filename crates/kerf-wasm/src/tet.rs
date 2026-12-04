//! Quadratic tetrahedra on a part's own shape (kerf_fe::tet) for today's app: a part meshed from its triangles kept
//! under a handle, its unknowns held, its solve run a few iterations at a time (so the worker can report progress and
//! stop between them), then its stresses at the nodes and its movement and stress at any points read back.

use std::cell::RefCell;

use kerf_fe::tet::after;
use kerf_fe::tet::study::{MeshError, Model};

thread_local! {
    static TETS: RefCell<Vec<Option<Model>>> = const { RefCell::new(Vec::new()) };
}

fn with_tet<T>(handle: u32, f: impl FnOnce(&mut Model) -> T) -> Option<T> {
    TETS.with(|all| all.borrow_mut().get_mut(handle as usize).and_then(|m| m.as_mut()).map(f))
}

/// Meshes a part. `head` holds 8 numbers: points, triangles, whether `faces` is given (1) or the faces are found by
/// the angle between neighbouring triangles (0), that angle (degrees), the lattice's spacing h (mm), Young's modulus
/// (MPa), Poisson's ratio, and whether `normals` is given (1: the smooth surface's normal at each point) or not (0).
/// `points` is 3 numbers a point, `tris` 3 a triangle, `faces` one a triangle, `normals` 3 a point. Returns a handle,
/// or -1 for no triangles, -2 where the lattice found no inside.
///
/// # Safety
/// Each pointer is to as many numbers as `head` says (`faces` and `normals` may be null when it says none).
#[no_mangle]
pub unsafe extern "C" fn tet_new(head: *const f64, points: *const f64, tris: *const u32, faces: *const u32, normals: *const f64) -> i32 {
    let h = std::slice::from_raw_parts(head, 8);
    let (np, nt, given) = (h[0] as usize, h[1] as usize, h[2] != 0.0);
    let p = std::slice::from_raw_parts(points, 3 * np);
    let t = std::slice::from_raw_parts(tris, 3 * nt);
    let pts: Vec<[f64; 3]> = p.chunks(3).map(|c| [c[0], c[1], c[2]]).collect();
    let tri: Vec<[u32; 3]> = t.chunks(3).map(|c| [c[0], c[1], c[2]]).collect();
    let f = if given && !faces.is_null() { Some(std::slice::from_raw_parts(faces, nt)) } else { None };
    let nr: Option<Vec<[f64; 3]>> = if h[7] != 0.0 && !normals.is_null() { Some(std::slice::from_raw_parts(normals, 3 * np).chunks(3).map(|c| [c[0], c[1], c[2]]).collect()) } else { None };
    match Model::new(&pts, &tri, f, nr.as_deref(), h[3], h[4], h[5], h[6]) {
        Ok(m) => keep(m),
        Err(MeshError::NoTriangles) => -1,
        Err(MeshError::Empty) => -2,
    }
}

/// Keeps a model in the first free slot; its handle.
fn keep(m: Model) -> i32 {
    TETS.with(|all| {
        let mut all = all.borrow_mut();
        match all.iter().position(|slot| slot.is_none()) {
            Some(i) => {
                all[i] = Some(m);
                i as i32
            }
            None => {
                all.push(Some(m));
                all.len() as i32 - 1
            }
        }
    })
}

/// The region of a meshed part within a box meshed alone (Model::sub), as a model of its own. `head` holds 9 numbers:
/// the box's lowest and highest corners (3 each), the lattice's spacing h (mm), Young's modulus (MPa) and Poisson's
/// ratio. Returns a handle, or -2 where the box holds none of the part, -3 for no such model.
///
/// # Safety
/// `head` has 9 numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_sub(handle: u32, head: *const f64) -> i32 {
    let h = std::slice::from_raw_parts(head, 9);
    let made = with_tet(handle, |m| m.sub([h[0], h[1], h[2]], [h[3], h[4], h[5]], h[6], h[7], h[8]));
    match made {
        None => -3,
        Some(Err(MeshError::NoTriangles)) => -1,
        Some(Err(MeshError::Empty)) => -2,
        Some(Ok(m)) => keep(m),
    }
}

/// The movement at n points (3 numbers each) from the movements u (3 a node), through the quadratic shapes of the
/// element each is in (Model::disp_at), into out (NaN for a point far from the mesh). Returns 1 (0: no such model).
///
/// # Safety
/// u is 3 × nodes numbers, points 3 n, out room for 3 n.
#[no_mangle]
pub unsafe extern "C" fn tet_disp_at(handle: u32, u: *const f64, points: *const f64, n: usize, out: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let u = std::slice::from_raw_parts(u, 3 * m.t.nodes());
        let v = m.disp_at(std::slice::from_raw_parts(points, 3 * n), u);
        std::slice::from_raw_parts_mut(out, 3 * n).copy_from_slice(&v);
        1
    })
    .unwrap_or(0)
}

/// What the mesh is, into `out` (16 numbers): nodes, corner nodes, elements, boundary faces, h, the smallest dihedral
/// angle (degrees), the surface's open edges, the surface's volume and the mesh's, the corners kept sharp and
/// missed, the nodes moved onto edges, the boundary edges still across an edge, the slabs the elements are in, and
/// the preconditioner's levels (0 before tet_hold). Returns 1 (0: no such model).
///
/// # Safety
/// `out` has room for 16 numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_info(handle: u32, out: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let o = std::slice::from_raw_parts_mut(out, 16);
        let r = &m.report;
        let v = [
            m.t.nodes() as f64,
            m.t.corners as f64,
            m.t.el.len() as f64,
            m.t.faces.len() as f64,
            m.h,
            m.smallest,
            m.open_edges as f64,
            m.surface_volume,
            m.volume,
            r.corners as f64,
            r.corners_missed as f64,
            r.edge_nodes as f64,
            r.crossing as f64,
            (m.t.slabs.len() - 1) as f64,
            m.levels().len() as f64,
            0.0,
        ];
        o.copy_from_slice(&v);
        1
    })
    .unwrap_or(0)
}

/// The nodes' positions into `out` (3 a node, the corners first). Returns 1.
///
/// # Safety
/// `out` has room for 3 × nodes numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_nodes(handle: u32, out: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let o = std::slice::from_raw_parts_mut(out, 3 * m.t.nodes());
        for (i, p) in m.t.x.iter().enumerate() {
            o[3 * i..3 * i + 3].copy_from_slice(p);
        }
        1
    })
    .unwrap_or(0)
}

/// The boundary faces into `out`, 8 numbers each: their six nodes (corners a, b, c, facing out, then the middles of
/// ab, bc, ca), the part's face each lies on (u32::MAX: none found) and the input triangle nearest its middle.
/// Returns 1.
///
/// # Safety
/// `out` has room for 8 × faces numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_faces(handle: u32, out: *mut u32) -> u32 {
    with_tet(handle, |m| {
        let o = std::slice::from_raw_parts_mut(out, 8 * m.t.faces.len());
        for (k, f) in m.t.faces.iter().enumerate() {
            o[8 * k..8 * k + 6].copy_from_slice(f);
            o[8 * k + 6] = m.face[k];
            o[8 * k + 7] = m.src[k];
        }
        1
    })
    .unwrap_or(0)
}

/// The elements' nodes into `out`, 10 each (corners, then the middles of edges 01, 12, 02, 03, 13, 23). Returns 1.
///
/// # Safety
/// `out` has room for 10 × elements numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_elements(handle: u32, out: *mut u32) -> u32 {
    with_tet(handle, |m| {
        let o = std::slice::from_raw_parts_mut(out, 10 * m.t.el.len());
        for (k, q) in m.t.el.iter().enumerate() {
            o[10 * k..10 * k + 10].copy_from_slice(q);
        }
        1
    })
    .unwrap_or(0)
}

/// Holds the unknowns marked 1 in `held` (3 a node) and builds the preconditioner for them. Returns 1.
///
/// # Safety
/// `held` is 3 × nodes bytes.
#[no_mangle]
pub unsafe extern "C" fn tet_hold(handle: u32, held: *const u8) -> u32 {
    with_tet(handle, |m| {
        let h = std::slice::from_raw_parts(held, 3 * m.t.nodes());
        m.hold(h.iter().map(|&b| b != 0).collect());
        1
    })
    .unwrap_or(0)
}

/// y = K·x (3 a node; not masked: a held unknown's entry is the force that holds it, less what is put on it there).
/// Returns 1.
///
/// # Safety
/// x and y are 3 × nodes numbers each.
#[no_mangle]
pub unsafe extern "C" fn tet_apply(handle: u32, x: *const f64, y: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let n = 3 * m.t.nodes();
        m.t.apply(std::slice::from_raw_parts(x, n), std::slice::from_raw_parts_mut(y, n));
        1
    })
    .unwrap_or(0)
}

/// Starts the solve of K·u = b on the free unknowns, from `x0` (the held unknowns' set values and a first guess at
/// the rest; null: from nothing), to `tol` of b's size or `max` iterations. Returns 1.
///
/// # Safety
/// b and x0 are 3 × nodes numbers each (x0 may be null).
#[no_mangle]
pub unsafe extern "C" fn tet_start(handle: u32, b: *const f64, x0: *const f64, tol: f64, max: u32) -> u32 {
    with_tet(handle, |m| {
        let n = 3 * m.t.nodes();
        let b = std::slice::from_raw_parts(b, n).to_vec();
        let x = if x0.is_null() { vec![0.0; n] } else { std::slice::from_raw_parts(x0, n).to_vec() };
        if m.levels().is_empty() {
            return 0;
        }
        m.start(&b, &x, tol, max as usize);
        1
    })
    .unwrap_or(0)
}

/// Up to n iterations of the solve; returns 1 while it has more to do, 0 once done.
#[no_mangle]
pub extern "C" fn tet_step(handle: u32, n: u32) -> u32 {
    with_tet(handle, |m| m.step(n as usize) as u32).unwrap_or(0)
}

/// The solve so far into `out` (4 numbers: iterations, relative residual, 1 if it reached the tolerance, the
/// preconditioner's levels), and its movements into `u` (3 a node) unless u is null. Returns 1.
///
/// # Safety
/// out has room for 4 numbers, u (when not null) for 3 × nodes.
#[no_mangle]
pub unsafe extern "C" fn tet_state(handle: u32, out: *mut f64, u: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let levels = m.levels().len() as f64;
        let Some((it, res, ok, x)) = m.state() else { return 0 };
        let o = std::slice::from_raw_parts_mut(out, 4);
        o.copy_from_slice(&[it as f64, res, ok as u32 as f64, levels]);
        if !u.is_null() {
            std::slice::from_raw_parts_mut(u, x.len()).copy_from_slice(x);
        }
        1
    })
    .unwrap_or(0)
}

/// The stress at each node (6 a node: xx, yy, zz, xy, yz, zx, MPa), each element's own there averaged over the
/// elements round it by volume, from the movements u. Returns 1.
///
/// # Safety
/// u is 3 × nodes numbers, out has room for 6 × nodes.
#[no_mangle]
pub unsafe extern "C" fn tet_stress(handle: u32, u: *const f64, out: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let n = m.t.nodes();
        let s = m.t.nodal_stress(std::slice::from_raw_parts(u, 3 * n));
        let o = std::slice::from_raw_parts_mut(out, 6 * n);
        for (i, v) in s.iter().enumerate() {
            o[6 * i..6 * i + 6].copy_from_slice(v);
        }
        1
    })
    .unwrap_or(0)
}

/// The movement and the nodal stress field at n points (3 numbers each), through the quadratic shapes of the element
/// each is in (or nearest, within a few elements), on the threads: into `out` 10 numbers a point, 1 where it was found
/// (else 0, and zeros), the movement (3) and the stress (6). u: the movements (3 a node), ns: the nodal stresses (6 a
/// node). Returns 1.
///
/// # Safety
/// As said.
#[no_mangle]
pub unsafe extern "C" fn tet_sample(handle: u32, u: *const f64, ns: *const f64, points: *const f64, n: usize, out: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let nn = m.t.nodes();
        let u = std::slice::from_raw_parts(u, 3 * nn);
        let s = std::slice::from_raw_parts(ns, 6 * nn);
        let ns: Vec<[f64; 6]> = s.chunks(6).map(|c| [c[0], c[1], c[2], c[3], c[4], c[5]]).collect();
        let p = std::slice::from_raw_parts(points, 3 * n);
        let o = std::slice::from_raw_parts_mut(out, 10 * n);
        m.sample_all(p, u, &ns, o);
        1
    })
    .unwrap_or(0)
}

/// The most any element turns (radians) under the movements u (3 a node): half the curl of its movement from its
/// corners', as the page worked it (kerf_fe::tet::after::max_turn). -1 for no such model.
///
/// # Safety
/// u is 3 × nodes numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_turn(handle: u32, u: *const f64) -> f64 {
    with_tet(handle, |m| after::max_turn(&m.t, std::slice::from_raw_parts(u, 3 * m.t.nodes()))).unwrap_or(-1.0)
}

/// What follows a solve with movements u (3 a node), in one go on the threads (Model::after). `head` holds 8 numbers:
/// how many nodes `from` has, r, the size of the cells for nearness, the allowable stress, Young's modulus, Poisson's
/// ratio, the shear modulus, and how many points `points` has (3 numbers each). Into `vm` and `sf` (4-byte numbers,
/// one a node: von Mises stress, safety factor), `size` (the strain's size, one a node), `near` (a byte a node: 1
/// within r of a node of `from`), `samples` (10 numbers a point, as tet_sample) and `picks` (6 + MOVED_FIRST numbers:
/// the nodes of the largest strain size, stress and least safety, of the largest stress and least safety not near
/// (-1: none), how many nodes move within a few parts in 10⁹ of the most, and the first of them). Returns 1 (0: no
/// such model).
///
/// # Safety
/// Each pointer has room for as many numbers as said.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn tet_after(handle: u32, head: *const f64, u: *const f64, from: *const u32, points: *const f64, vm: *mut f32, sf: *mut f32,
    size: *mut f64, near: *mut u8, samples: *mut f64, picks: *mut f64) -> u32 {
    let h = std::slice::from_raw_parts(head, 8);
    let (nf, np) = (h[0] as usize, h[7] as usize);
    with_tet(handle, |m| {
        let nn = m.t.nodes();
        let u = std::slice::from_raw_parts(u, 3 * nn);
        let from = std::slice::from_raw_parts(from, nf);
        let p = std::slice::from_raw_parts(points, 3 * np);
        let o = std::slice::from_raw_parts_mut(samples, 10 * np);
        let (f, nr) = m.after(u, from, h[1], h[2], h[3], h[4], h[5], h[6], p, o);
        std::slice::from_raw_parts_mut(vm, nn).copy_from_slice(&f.vm);
        std::slice::from_raw_parts_mut(sf, nn).copy_from_slice(&f.sf);
        std::slice::from_raw_parts_mut(size, nn).copy_from_slice(&f.size);
        std::slice::from_raw_parts_mut(near, nn).copy_from_slice(&nr);
        let k = std::slice::from_raw_parts_mut(picks, 6 + after::MOVED_FIRST);
        let none = |n: Option<usize>| n.map_or(-1.0, |n| n as f64);
        k[..6].copy_from_slice(&[f.big as f64, f.top as f64, f.least as f64, none(f.top_away), none(f.least_away), f.moved as f64]);
        for (i, &n) in f.moved_first.iter().enumerate() {
            k[6 + i] = n as f64;
        }
        1
    })
    .unwrap_or(0)
}

/// The nodal stresses (6 numbers each) of the last tet_after at n nodes, into out. Returns 1 (0: no such model, none
/// yet, or a node past the last).
///
/// # Safety
/// nodes has n numbers, out room for 6 n.
#[no_mangle]
pub unsafe extern "C" fn tet_stress_rows(handle: u32, nodes: *const u32, n: usize, out: *mut f64) -> u32 {
    with_tet(handle, |m| m.stress_rows(std::slice::from_raw_parts(nodes, n), std::slice::from_raw_parts_mut(out, 6 * n)) as u32).unwrap_or(0)
}

/// The whole mesh's error and energy under the movements u with the last tet_after's nodal stresses (Model::
/// energy_error), into out (2 numbers). Returns 1 (0: no such model, or no tet_after yet).
///
/// # Safety
/// u is 3 × nodes numbers, out room for 2.
#[no_mangle]
pub unsafe extern "C" fn tet_energy_error(handle: u32, u: *const f64, out: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let u = std::slice::from_raw_parts(u, 3 * m.t.nodes());
        let Some((e, a)) = m.energy_error(u) else { return 0 };
        std::slice::from_raw_parts_mut(out, 2).copy_from_slice(&[e, a]);
        1
    })
    .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn tet_drop(handle: u32) {
    TETS.with(|all| {
        if let Some(slot) = all.borrow_mut().get_mut(handle as usize) {
            *slot = None;
        }
    });
}
