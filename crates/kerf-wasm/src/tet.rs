//! Quadratic tetrahedra on a part's own shape (kerf_fe::tet) for today's app: a part meshed from its triangles kept
//! under a handle, its unknowns held, its solve run a few iterations at a time (so the worker can report progress and
//! stop between them), then its stresses at the nodes and its movement and stress at any points read back.

use std::cell::RefCell;

use kerf_fe::tet::study::{MeshError, Model};

thread_local! {
    static TETS: RefCell<Vec<Option<Model>>> = const { RefCell::new(Vec::new()) };
}

fn with_tet<T>(handle: u32, f: impl FnOnce(&mut Model) -> T) -> Option<T> {
    TETS.with(|all| all.borrow_mut().get_mut(handle as usize).and_then(|m| m.as_mut()).map(f))
}

/// Meshes a part. `head` holds 7 numbers: points, triangles, whether `faces` is given (1) or the faces are found by
/// the angle between neighbouring triangles (0), that angle (degrees), the lattice's spacing h (mm), Young's modulus
/// (MPa) and Poisson's ratio. `points` is 3 numbers a point, `tris` 3 a triangle, `faces` one a triangle. Returns a
/// handle, or -1 for no triangles, -2 where the lattice found no inside.
///
/// # Safety
/// Each pointer is to as many numbers as `head` says (`faces` may be null when it says none).
#[no_mangle]
pub unsafe extern "C" fn tet_new(head: *const f64, points: *const f64, tris: *const u32, faces: *const u32) -> i32 {
    let h = std::slice::from_raw_parts(head, 7);
    let (np, nt, given) = (h[0] as usize, h[1] as usize, h[2] != 0.0);
    let p = std::slice::from_raw_parts(points, 3 * np);
    let t = std::slice::from_raw_parts(tris, 3 * nt);
    let pts: Vec<[f64; 3]> = p.chunks(3).map(|c| [c[0], c[1], c[2]]).collect();
    let tri: Vec<[u32; 3]> = t.chunks(3).map(|c| [c[0], c[1], c[2]]).collect();
    let f = if given && !faces.is_null() { Some(std::slice::from_raw_parts(faces, nt)) } else { None };
    match Model::new(&pts, &tri, f, h[3], h[4], h[5], h[6]) {
        Ok(m) => TETS.with(|all| {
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
        }),
        Err(MeshError::NoTriangles) => -1,
        Err(MeshError::Empty) => -2,
    }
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

#[no_mangle]
pub extern "C" fn tet_drop(handle: u32) {
    TETS.with(|all| {
        if let Some(slot) = all.borrow_mut().get_mut(handle as usize) {
            *slot = None;
        }
    });
}
