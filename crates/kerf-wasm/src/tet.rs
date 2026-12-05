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

/// tet_disp_at for nu movement fields at once (`us`: 3 × nodes numbers each, one after another), the points located
/// once (Model::disp_many): into `out` one field's movements at all n points after another's. Returns 1 (0: no such
/// model).
///
/// # Safety
/// us is nu × 3 × nodes numbers, points 3 n, out room for nu × 3 n.
#[no_mangle]
pub unsafe extern "C" fn tet_disp_many(handle: u32, us: *const f64, nu: u32, points: *const f64, n: usize, out: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let nn = 3 * m.t.nodes();
        let all = std::slice::from_raw_parts(us, nu as usize * nn);
        let fields: Vec<&[f64]> = all.chunks_exact(nn.max(1)).collect();
        let v = m.disp_many(std::slice::from_raw_parts(points, 3 * n), &fields);
        std::slice::from_raw_parts_mut(out, v.len()).copy_from_slice(&v);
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

/// Shrinks the part's length where (x − c)·a lies between t0 and t1 by delta, mm (Tet10::set_shrink: a tightened
/// bolt's free length; delta 0 takes it off): its stresses come from its movements less that misfit from then on.
/// `head` holds 9 numbers: c (3), a (3, unit), t0, t1 and delta. Returns 1 (0: no such model).
///
/// # Safety
/// `head` has 9 numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_shrink(handle: u32, head: *const f64) -> u32 {
    with_tet(handle, |m| {
        let h = std::slice::from_raw_parts(head, 9);
        m.t.set_shrink([h[0], h[1], h[2]], [h[3], h[4], h[5]], h[6], h[7], h[8]);
        1
    })
    .unwrap_or(0)
}

/// What the part's misfit (tet_shrink) puts on its nodes, K·misfit, into `out` (3 a node; nothing without one).
/// Returns 1.
///
/// # Safety
/// `out` has room for 3 × nodes numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_shrink_load(handle: u32, out: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let o = std::slice::from_raw_parts_mut(out, 3 * m.t.nodes());
        o.fill(0.0);
        m.t.shrink_load(o);
        1
    })
    .unwrap_or(0)
}

/// Warms the part to `temps` (every node's temperature, °C), each element expanding alpha (1/K) for each degree over
/// t0 (Tet10::set_warm: its free strain, from the temperature's linear part in it); null temps take it off. Its
/// stresses come from its strain less that from then on. Returns 1 (0: no such model).
///
/// # Safety
/// `temps` is null or has a number for each node.
#[no_mangle]
pub unsafe extern "C" fn tet_warm(handle: u32, temps: *const f64, alpha: f64, t0: f64) -> u32 {
    with_tet(handle, |m| {
        if temps.is_null() {
            m.t.set_warm(&[], &[], t0);
        } else {
            let t = std::slice::from_raw_parts(temps, m.t.nodes());
            let a = vec![alpha; m.t.el.len()];
            m.t.set_warm(t, &a, t0);
        }
        1
    })
    .unwrap_or(0)
}

/// What the part's free strain (tet_warm) puts on its nodes, ∫Bᵀ·C·ε₀ dV, into `out` (3 a node; nothing without
/// one). Returns 1.
///
/// # Safety
/// `out` has room for 3 × nodes numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_warm_load(handle: u32, out: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let o = std::slice::from_raw_parts_mut(out, 3 * m.t.nodes());
        o.fill(0.0);
        m.t.warm_load(o);
        1
    })
    .unwrap_or(0)
}

/// Sets each element's modulus (MPa, in the order of tet_elements), as a hot plastic softens; before tet_hold, whose
/// preconditioner is made for the stiffness then. Returns 1.
///
/// # Safety
/// `e` has a number for each element.
#[no_mangle]
pub unsafe extern "C" fn tet_moduli(handle: u32, e: *const f64) -> u32 {
    with_tet(handle, |m| {
        let v = std::slice::from_raw_parts(e, m.t.el.len()).to_vec();
        m.t.set_moduli(v);
        1
    })
    .unwrap_or(0)
}

/// The force across the plane through c square to a (Tet10::section: what the side a points from pulls on the
/// other), from the movements u, into `out` (4 numbers: the force (3), N, and the area cut, mm²). `head` holds c (3)
/// and a (3, unit). Returns 1.
///
/// # Safety
/// `u` is 3 × nodes numbers, `head` 6, and `out` has room for 4.
#[no_mangle]
pub unsafe extern "C" fn tet_section(handle: u32, u: *const f64, head: *const f64, out: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let h = std::slice::from_raw_parts(head, 6);
        let (f, a) = m.t.section(std::slice::from_raw_parts(u, 3 * m.t.nodes()), [h[0], h[1], h[2]], [h[3], h[4], h[5]]);
        std::slice::from_raw_parts_mut(out, 4).copy_from_slice(&[f[0], f[1], f[2], a]);
        1
    })
    .unwrap_or(0)
}

/// The strain energy the movements u (3 a node) store in the part, its misfit (tet_shrink) taken off, N·mm; -1 for no
/// such model.
///
/// # Safety
/// `u` is 3 × nodes numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_energy(handle: u32, u: *const f64) -> f64 {
    with_tet(handle, |m| m.t.energy(std::slice::from_raw_parts(u, 3 * m.t.nodes()))).unwrap_or(-1.0)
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
    after_into(handle, head, u, std::ptr::null(), from, points, vm, sf, size, near, samples, picks)
}

/// tet_after with the nodal stresses `ns` given (6 a node: a field that is not u's own, as shaking's peaks) rather than
/// worked out from u (Model::after_with).
///
/// # Safety
/// As tet_after; ns has 6 × nodes numbers.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn tet_after_ns(handle: u32, head: *const f64, u: *const f64, ns: *const f64, from: *const u32, points: *const f64, vm: *mut f32,
    sf: *mut f32, size: *mut f64, near: *mut u8, samples: *mut f64, picks: *mut f64) -> u32 {
    after_into(handle, head, u, ns, from, points, vm, sf, size, near, samples, picks)
}

#[allow(clippy::too_many_arguments)]
unsafe fn after_into(handle: u32, head: *const f64, u: *const f64, ns: *const f64, from: *const u32, points: *const f64, vm: *mut f32, sf: *mut f32,
    size: *mut f64, near: *mut u8, samples: *mut f64, picks: *mut f64) -> u32 {
    let h = std::slice::from_raw_parts(head, 8);
    let (nf, np) = (h[0] as usize, h[7] as usize);
    with_tet(handle, |m| {
        let nn = m.t.nodes();
        let u = std::slice::from_raw_parts(u, 3 * nn);
        let from = std::slice::from_raw_parts(from, nf);
        let p = std::slice::from_raw_parts(points, 3 * np);
        let o = std::slice::from_raw_parts_mut(samples, 10 * np);
        let (f, nr) = if ns.is_null() {
            m.after(u, from, h[1], h[2], h[3], h[4], h[5], h[6], p, o)
        } else {
            let s: Vec<[f64; 6]> = std::slice::from_raw_parts(ns, 6 * nn).chunks_exact(6).map(|c| [c[0], c[1], c[2], c[3], c[4], c[5]]).collect();
            m.after_with(u, s, from, h[1], h[2], h[3], h[4], h[5], h[6], p, o)
        };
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

/// ns shapes of n numbers each, one after another (none where p is null).
///
/// # Safety
/// p (when not null) has ns × n numbers.
unsafe fn shapes_at(p: *const f64, ns: u32, n: usize) -> Vec<Vec<f64>> {
    if p.is_null() || ns == 0 {
        return Vec::new();
    }
    std::slice::from_raw_parts(p, ns as usize * n).chunks(n).map(|c| c.to_vec()).collect()
}

/// Starts the search for the k lowest natural frequencies of the part held as tet_hold holds it (Model::modes_start):
/// `rho` its elements' densities (t/mm³, one an element); `under` null, or the movements of a solve (3 a node) whose
/// loads they are found under (their stresses' geometric stiffness added); `start` ns shapes to start from (3 × nodes
/// numbers each, one after another; the rest random); to a residual of tol in at most max steps. Returns 1 (0: no such
/// model, or no tet_hold yet).
///
/// # Safety
/// As said (`under` and `start` may be null).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn tet_modes_start(handle: u32, rho: *const f64, under: *const f64, k: u32, start: *const f64, ns: u32, tol: f64, max: u32) -> u32 {
    with_tet(handle, |m| {
        if m.levels().is_empty() {
            return 0;
        }
        let n = 3 * m.t.nodes();
        let rho = std::slice::from_raw_parts(rho, m.t.el.len()).to_vec();
        let under = if under.is_null() { None } else { Some(m.t.corner_stresses(std::slice::from_raw_parts(under, n))) };
        let st = shapes_at(start, ns, n);
        m.modes_start(rho, under, k as usize, &st, tol, max as usize);
        1
    })
    .unwrap_or(0)
}

/// Starts the search for the k lowest buckling load factors of the loads whose solve left the movements u (3 a node;
/// Model::buckle_start), held as tet_hold holds it: of the loads reversed where `reversed` is 1; up to the factor
/// `most` (one found by none past it); from ns shapes `start` as tet_modes_start. Returns 1 (0: no such model, or no
/// tet_hold yet).
///
/// # Safety
/// u is 3 × nodes numbers, start (when not null) ns × 3 × nodes.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn tet_buckle_start(handle: u32, u: *const f64, reversed: u32, k: u32, start: *const f64, ns: u32, tol: f64, max: u32, most: f64) -> u32 {
    with_tet(handle, |m| {
        if m.levels().is_empty() {
            return 0;
        }
        let n = 3 * m.t.nodes();
        let st = shapes_at(start, ns, n);
        m.buckle_start(std::slice::from_raw_parts(u, n), reversed != 0, k as usize, &st, tol, max as usize, most);
        1
    })
    .unwrap_or(0)
}

/// Up to n steps of the eigen search; 1 while it has more to do, 0 once it is over.
#[no_mangle]
pub extern "C" fn tet_eig_step(handle: u32, n: u32) -> u32 {
    with_tet(handle, |m| m.eig_step(n as usize) as u32).unwrap_or(0)
}

/// The eigen search so far into `out` (3 + k numbers, at most `room`: its steps, the largest residual of the pairs
/// wanted, 1 if they are all within its tolerance, then their values θ: ω² (1/s²) for the frequencies, −1/factor for
/// buckling). Returns k (0: no search).
///
/// # Safety
/// out has room for `room` numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_eig_state(handle: u32, out: *mut f64, room: u32) -> u32 {
    with_tet(handle, |m| {
        let Some((it, res, ok, th)) = m.eig_state() else { return 0 };
        let o = std::slice::from_raw_parts_mut(out, room as usize);
        let head = [it as f64, res, ok as u32 as f64];
        for (i, v) in head.iter().chain(th.iter()).enumerate().take(o.len()) {
            o[i] = *v;
        }
        th.len() as u32
    })
    .unwrap_or(0)
}

/// The eigen search's j-th shape into `out` (3 a node; φᵀ·M·φ = 1 for the frequencies, φᵀ·K·φ = 1 for buckling).
/// Returns 1 (0: no such shape).
///
/// # Safety
/// out has room for 3 × nodes numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_eig_vector(handle: u32, j: u32, out: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let Some(v) = m.eig_vector(j as usize) else { return 0 };
        std::slice::from_raw_parts_mut(out, v.len()).copy_from_slice(&v);
        1
    })
    .unwrap_or(0)
}

/// The eigen search's shapes of the pairs wanted at n points (3 numbers each), the points located once (Model::eig_at):
/// into `out` one shape's movements at all the points after another's (3 numbers a point; NaN far from the mesh).
/// Returns how many shapes (0: no search).
///
/// # Safety
/// points has 3 n numbers, out room for 3 n × the pairs wanted.
#[no_mangle]
pub unsafe extern "C" fn tet_eig_at(handle: u32, points: *const f64, n: usize, out: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let Some(v) = m.eig_at(std::slice::from_raw_parts(points, 3 * n)) else { return 0 };
        std::slice::from_raw_parts_mut(out, v.len()).copy_from_slice(&v);
        (v.len() / (3 * n).max(1)) as u32
    })
    .unwrap_or(0)
}

/// Ends the eigen search (its vectors' memory back).
#[no_mangle]
pub extern "C" fn tet_eig_drop(handle: u32) {
    with_tet(handle, |m| m.eig_drop());
}

/// What shaking the supports puts on the part held as tet_hold holds it, and the mass that moves with them
/// (Model::mass_along): into `mr` M·r for r the unit movement along x, y and z (3 vectors of 3 a node, one after
/// another), into `along` the moving mass along each (t). rho: the elements' densities (t/mm³, one an element).
/// Returns 1 (0: no such model).
///
/// # Safety
/// rho has a number an element, mr room for 9 × nodes, along for 3.
#[no_mangle]
pub unsafe extern "C" fn tet_mass_along(handle: u32, rho: *const f64, mr: *mut f64, along: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let rho = std::slice::from_raw_parts(rho, m.t.el.len());
        let (v, a) = m.mass_along(rho);
        std::slice::from_raw_parts_mut(mr, v.len()).copy_from_slice(&v);
        std::slice::from_raw_parts_mut(along, 3).copy_from_slice(&a);
        1
    })
    .unwrap_or(0)
}

/// y = M·x (3 a node) for elements of densities rho (t/mm³, one an element). Returns 1 (0: no such model).
///
/// # Safety
/// rho has a number an element, x and y 3 × nodes each.
#[no_mangle]
pub unsafe extern "C" fn tet_mass_apply(handle: u32, rho: *const f64, x: *const f64, y: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let n = 3 * m.t.nodes();
        m.mass_apply(std::slice::from_raw_parts(rho, m.t.el.len()), std::slice::from_raw_parts(x, n), std::slice::from_raw_parts_mut(y, n));
        1
    })
    .unwrap_or(0)
}

// ---------- large deflection: an imperfect part's path past its buckling load (kerf_fe::tet::large) ----------

/// Draws the part imperfect (Model::imperfect): its corners moved off where they are drawn by amp times `shape` (3 a
/// node), its middles to their edges' middles; amp 0 draws it as it was, to the last bit. Returns 1 (0: no such model).
///
/// # Safety
/// shape is 3 × nodes numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_imperfect(handle: u32, shape: *const f64, amp: f64) -> u32 {
    with_tet(handle, |m| {
        let n = 3 * m.t.nodes();
        m.imperfect(std::slice::from_raw_parts(shape, n), amp);
        1
    })
    .unwrap_or(0)
}

/// Begins a large-deflection path under the loads b (3 a node; Model::large_begin), held as tet_hold holds it: by the
/// load to the factor `first`, then in how far node `ctrl` moves along `dir` (3 numbers, a unit), to the factor `upto`,
/// until that node has moved `far` (mm), or past a collapse; each step settled to a residual of tol of the loads.
/// Returns 1 (0: no such model, or no tet_hold yet).
///
/// # Safety
/// b is 3 × nodes numbers, dir 3.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn tet_large_begin(handle: u32, b: *const f64, ctrl: u32, dir: *const f64, first: f64, upto: f64, far: f64, tol: f64) -> u32 {
    with_tet(handle, |m| {
        if m.levels().is_empty() || ctrl as usize >= m.t.nodes() {
            return 0;
        }
        let n = 3 * m.t.nodes();
        let d = std::slice::from_raw_parts(dir, 3);
        m.large_begin(std::slice::from_raw_parts(b, n), ctrl as usize, [d[0], d[1], d[2]], first, upto, far, tol);
        1
    })
    .unwrap_or(0)
}

/// Up to n Newton iterations of the path; 1 while it goes on, 0 once it has ended.
#[no_mangle]
pub extern "C" fn tet_large_step(handle: u32, n: u32) -> u32 {
    with_tet(handle, |m| {
        for _ in 0..n.max(1) {
            if !m.large_step() {
                return 0;
            }
        }
        1
    })
    .unwrap_or(0)
}

/// The path so far into `out` (at most `room` numbers): how it ended (0 going on, 1 reached its load, 2 collapsed, 3
/// moved as far as it was to, 4 would not settle), its steps, steps thrown back, Newton and conjugate gradient
/// iterations, the load factor of the step under way, how many points, and how often its preconditioner was drawn
/// again on the part as bent; then each settled point's 11 numbers: its
/// load factor, how far the control node has moved along its way (mm), its movement (3), the largest von Mises stress
/// (MPa) and where (3), and the Newton and conjugate gradient iterations so far. Its last settled movements go into
/// `u` (3 a node) unless u is null. Returns how many points (0: no path).
///
/// # Safety
/// out has room for `room` numbers, u (when not null) for 3 × nodes.
#[no_mangle]
pub unsafe extern "C" fn tet_large_state(handle: u32, out: *mut f64, room: u32, u: *mut f64) -> u32 {
    use kerf_fe::tet::large::PathEnd;
    with_tet(handle, |m| {
        let Some(r) = m.path.as_ref() else { return 0 };
        let o = std::slice::from_raw_parts_mut(out, room as usize);
        let end = match r.end {
            None => 0.0,
            Some(PathEnd::Reached) => 1.0,
            Some(PathEnd::Collapsed) => 2.0,
            Some(PathEnd::Far) => 3.0,
            Some(PathEnd::Stuck) => 4.0,
        };
        let head = [end, r.steps as f64, r.rejected as f64, r.newtons as f64, r.cgs as f64, r.lam, r.path.len() as f64, r.redrawn as f64];
        let pts = r.path.iter().flat_map(|q| {
            [q.lam, q.along, q.moved[0], q.moved[1], q.moved[2], q.peak, q.peak_at[0], q.peak_at[1], q.peak_at[2], q.newtons as f64, q.cgs as f64]
        });
        for (i, v) in head.into_iter().chain(pts).enumerate().take(o.len()) {
            o[i] = v;
        }
        if !u.is_null() {
            std::slice::from_raw_parts_mut(u, r.last.0.len()).copy_from_slice(&r.last.0);
        }
        r.path.len() as u32
    })
    .unwrap_or(0)
}

/// The largest von Mises stress at any element's corners under the movements u (3 a node), large (as a path's points
/// give it: Tet10::large_peak), and where: 4 numbers into `out`. Returns 1 (0: no such model).
///
/// # Safety
/// u is 3 × nodes numbers, out has room for 4.
#[no_mangle]
pub unsafe extern "C" fn tet_large_peak(handle: u32, u: *const f64, out: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let (v, at) = m.t.large_peak(std::slice::from_raw_parts(u, 3 * m.t.nodes()));
        std::slice::from_raw_parts_mut(out, 4).copy_from_slice(&[v, at[0], at[1], at[2]]);
        1
    })
    .unwrap_or(0)
}

/// Ends the path (its memory back).
#[no_mangle]
pub extern "C" fn tet_large_drop(handle: u32) {
    with_tet(handle, |m| m.large_drop());
}

#[no_mangle]
pub extern "C" fn tet_drop(handle: u32) {
    TETS.with(|all| {
        if let Some(slot) = all.borrow_mut().get_mut(handle as usize) {
            *slot = None;
        }
    });
}

// ---------- current (kerf_fe::tet::current) ----------

/// Each element's conductivity for currents through the part, S/mm (0 where it does not conduct), every current's.
/// Returns 1 (0: no such model).
///
/// # Safety
/// sigma one number an element.
#[no_mangle]
pub unsafe extern "C" fn tet_current_sigma(handle: u32, sigma: *const f64) -> u32 {
    with_tet(handle, |m| {
        let s = std::slice::from_raw_parts(sigma, m.t.el.len()).to_vec();
        m.current_sigma(s);
        1
    })
    .unwrap_or(0)
}

/// A current from the `nf` nodes `from` to the `nt` nodes `to` (tet_current_sigma first): its number, or -1 where no
/// conductor joins them (-2: no such model, or no conductivities set).
///
/// # Safety
/// from has nf numbers, to nt.
#[no_mangle]
pub unsafe extern "C" fn tet_current_add(handle: u32, from: *const u32, nf: u32, to: *const u32, nt: u32) -> i32 {
    with_tet(handle, |m| {
        if m.currents.is_none() {
            return -2;
        }
        let (f, t) = (std::slice::from_raw_parts(from, nf as usize), std::slice::from_raw_parts(to, nt as usize));
        m.current_add(f, t).map_or(-1, |i| i as i32)
    })
    .unwrap_or(-2)
}

/// Current i's potential with 1 V across it into `phi` (one a node, V), from the last one found; into `info` (3
/// numbers) the conductance between its ends (S), the iterations and whether it converged (1). Returns 1 (0: no such
/// model or current).
///
/// # Safety
/// phi room for one a node, info for 3.
#[no_mangle]
pub unsafe extern "C" fn tet_current_solve(handle: u32, i: u32, tol: f64, max: u32, phi: *mut f64, info: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let Some((p, g, it, ok)) = m.current_solve(i as usize, tol, max as usize) else { return 0 };
        std::slice::from_raw_parts_mut(phi, p.len()).copy_from_slice(&p);
        std::slice::from_raw_parts_mut(info, 3).copy_from_slice(&[g, it as f64, ok as u32 as f64]);
        1
    })
    .unwrap_or(0)
}

/// The heat the potential `phi` (one a node, V) makes in each element into `power` (W), and how dense its current runs
/// at each element's middle into `density` (A/mm²). Returns 1 (0: no such model or no currents).
///
/// # Safety
/// phi one number a node, power and density room for one an element.
#[no_mangle]
pub unsafe extern "C" fn tet_current_power(handle: u32, phi: *const f64, power: *mut f64, density: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let ne = m.t.el.len();
        let Some((p, d)) = m.current_power(std::slice::from_raw_parts(phi, m.t.nodes())) else { return 0 };
        std::slice::from_raw_parts_mut(power, ne).copy_from_slice(&p);
        std::slice::from_raw_parts_mut(density, ne).copy_from_slice(&d);
        1
    })
    .unwrap_or(0)
}

/// Sets the heat made in each element to q + qt·T (W/mm³ and W/(mm³·K), T in °C; qt null: none), tet_heat_set first.
/// Returns 1 (0: no such model or no heat problem).
///
/// # Safety
/// q one number an element, qt too (or null).
#[no_mangle]
pub unsafe extern "C" fn tet_heat_made(handle: u32, q: *const f64, qt: *const f64) -> u32 {
    with_tet(handle, |m| {
        let ne = m.t.el.len();
        let qv = std::slice::from_raw_parts(q, ne).to_vec();
        let qtv = if qt.is_null() { Vec::new() } else { std::slice::from_raw_parts(qt, ne).to_vec() };
        m.heat_made(qv, qtv) as u32
    })
    .unwrap_or(0)
}

// ---------- heat (kerf_fe::tet::heat) ----------

/// Sets the part's heat problem. `head` holds 4 numbers: conductivity (W/(mm·K)), heat capacity (J/(mm³·K)), heat made
/// (W/mm³) and the surroundings' temperature for radiation (°C); `faces` 4 a boundary face (film, W/(mm²·K); the film's
/// air, °C; emissivity; heat let in, W/mm²); `fixed` one a node (the temperature it is held at, °C, or NaN: free).
/// Returns 1 (0: no such model).
///
/// # Safety
/// head has 4 numbers, faces 4 × boundary faces, fixed one a node.
#[no_mangle]
pub unsafe extern "C" fn tet_heat_set(handle: u32, head: *const f64, faces: *const f64, fixed: *const f64) -> u32 {
    with_tet(handle, |m| {
        let h = std::slice::from_raw_parts(head, 4);
        let nf = m.t.faces.len();
        let f = std::slice::from_raw_parts(faces, 4 * nf);
        let col = |c: usize| -> Vec<f64> { (0..nf).map(|i| f[4 * i + c]).collect() };
        let fixed = std::slice::from_raw_parts(fixed, m.t.nodes()).to_vec();
        m.heat_set(h[0], h[1], h[2], col(0), col(1), col(2), col(3), h[3], fixed);
        1
    })
    .unwrap_or(0)
}

/// Radiation between the part's faces that see one another (tet_heat_set first), in about `patches` patches from
/// about `rays` rays: into `out` (3 numbers) its patches, the rays traced, and the share of the radiating faces' view
/// that falls on other faces. Returns 1, or 0 where no face sees another (or no such model or heat problem).
///
/// # Safety
/// out room for 3.
#[no_mangle]
pub unsafe extern "C" fn tet_heat_radiate(handle: u32, patches: u32, rays: u32, out: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let Some((np, traced, shared)) = m.heat_radiate(patches as usize, rays as usize) else { return 0 };
        std::slice::from_raw_parts_mut(out, 3).copy_from_slice(&[np as f64, traced as f64, shared]);
        1
    })
    .unwrap_or(0)
}

/// The steady temperatures (one a node, °C) from `start` (one a node), into `temps`; into `info` (4 numbers): conjugate
/// gradient iterations, the last relative residual, Newton's passes and whether it converged (1). Returns 1 (0: no such
/// model or no heat problem set).
///
/// # Safety
/// start and temps one number a node, info room for 4.
#[no_mangle]
pub unsafe extern "C" fn tet_heat_steady(handle: u32, start: *const f64, tol: f64, max: u32, temps: *mut f64, info: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let n = m.t.nodes();
        let Some(s) = m.heat_steady(std::slice::from_raw_parts(start, n), tol, max as usize) else { return 0 };
        std::slice::from_raw_parts_mut(temps, n).copy_from_slice(&s.temps);
        std::slice::from_raw_parts_mut(info, 4).copy_from_slice(&[s.iterations as f64, s.residual, s.newtons as f64, s.converged as u32 as f64]);
        1
    })
    .unwrap_or(0)
}

/// Where the heat goes at the temperatures `temps` (one a node), into `out` (4 numbers, W): made, into the films, out
/// by radiation, into the held nodes. Returns 1 (0: no such model or no heat problem set).
///
/// # Safety
/// temps one number a node, out room for 4.
#[no_mangle]
pub unsafe extern "C" fn tet_heat_balance(handle: u32, temps: *const f64, out: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let Some(b) = m.heat_balance(std::slice::from_raw_parts(temps, m.t.nodes())) else { return 0 };
        std::slice::from_raw_parts_mut(out, 4).copy_from_slice(&b);
        1
    })
    .unwrap_or(0)
}

/// Starts a warm-up of `end` seconds from `start` °C, each step's error kept to rtol of how far the temperatures have
/// moved, its steps landing on the `n` moments `stops` (s, in order). Returns 1 (0: no such model or no heat problem).
///
/// # Safety
/// stops has n numbers (may be null when n is 0).
#[no_mangle]
pub unsafe extern "C" fn tet_warm_begin(handle: u32, end: f64, start: f64, rtol: f64, stops: *const f64, n: u32) -> u32 {
    with_tet(handle, |m| {
        let s = if n > 0 && !stops.is_null() { std::slice::from_raw_parts(stops, n as usize).to_vec() } else { Vec::new() };
        m.warm_begin(end, start, rtol, s) as u32
    })
    .unwrap_or(0)
}

/// Up to n steps of the warm-up, each solve to tol of its load at most (and a thousandth of its first residual) in at
/// most max iterations. Returns 1 while it has further to go, 0 once it has reached its end.
#[no_mangle]
pub extern "C" fn tet_warm_step(handle: u32, n: u32, tol: f64, max: u32) -> u32 {
    with_tet(handle, |m| m.warm_step(n as usize, tol, max as usize) as u32).unwrap_or(0)
}

/// The warm-up's state into `out` (6 numbers): the time reached (s), steps taken, steps taken again shorter, conjugate
/// gradient iterations, the worst relative residual, and whether it is done (1); and where `temps` is not null the
/// temperatures reached (one a node). Returns 1 (0: none under way).
///
/// # Safety
/// out room for 6; temps null or room for one number a node.
#[no_mangle]
pub unsafe extern "C" fn tet_warm_state(handle: u32, out: *mut f64, temps: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let Some(w) = m.warm.as_ref() else { return 0 };
        std::slice::from_raw_parts_mut(out, 6).copy_from_slice(&[w.t, w.steps as f64, w.rejected as f64, w.iterations as f64, w.residual, w.done() as u32 as f64]);
        if !temps.is_null() {
            let x = w.temps();
            std::slice::from_raw_parts_mut(temps, x.len()).copy_from_slice(x);
        }
        1
    })
    .unwrap_or(0)
}

/// A field of one number a node (`v`: temperatures) at n points (3 numbers each), through the quadratic shapes of the
/// element each is in, into out (NaN for a point far from the mesh); where `outside` is not null, into it how far
/// outside that element each point lies (the most its barycentric coordinates go below nothing: 0 inside, NaN where
/// none was near); near: the rings of boxes round each point's own searched for its element (2; 1 for a grid through
/// the part, which needs nothing further off). Returns 1 (0: no such model).
///
/// # Safety
/// v one number a node, points 3 n, out room for n, outside null or room for n.
#[no_mangle]
pub unsafe extern "C" fn tet_scalar_at(handle: u32, v: *const f64, points: *const f64, n: usize, out: *mut f64, outside: *mut f64, near: u32) -> u32 {
    with_tet(handle, |m| {
        let v = std::slice::from_raw_parts(v, m.t.nodes());
        let (x, off) = m.scalar_at_outside(std::slice::from_raw_parts(points, 3 * n), v, near as usize);
        std::slice::from_raw_parts_mut(out, n).copy_from_slice(&x);
        if !outside.is_null() {
            std::slice::from_raw_parts_mut(outside, n).copy_from_slice(&off);
        }
        1
    })
    .unwrap_or(0)
}

/// A field of one number a node (`v`: temperatures) on a grid (Model::scalar_grid): `head` holds its first point (3),
/// its spacing (3), its points along x, y and z (3) and how far past an element's corners' box a point is still read
/// from it (1, mm); into out each point's value (NaN where no element is that near) and, where `outside` is not null,
/// how far outside the element it was read from it lies (0 inside). Returns 1 (0: no such model).
///
/// # Safety
/// v one number a node, head 10, out room for the grid's points, outside null or room for them.
#[no_mangle]
pub unsafe extern "C" fn tet_scalar_grid(handle: u32, v: *const f64, head: *const f64, out: *mut f64, outside: *mut f64) -> u32 {
    with_tet(handle, |m| {
        let v = std::slice::from_raw_parts(v, m.t.nodes());
        let h = std::slice::from_raw_parts(head, 10);
        let (x, off) = m.scalar_grid(v, [h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6] as usize, h[7] as usize, h[8] as usize], h[9]);
        std::slice::from_raw_parts_mut(out, x.len()).copy_from_slice(&x);
        if !outside.is_null() {
            std::slice::from_raw_parts_mut(outside, off.len()).copy_from_slice(&off);
        }
        1
    })
    .unwrap_or(0)
}

// ---------- heat through parts that touch (kerf_fe::tet::heat_parts) ----------

use kerf_fe::tet::heat_parts::HeatParts;

thread_local! {
    static HEATS: RefCell<Vec<Option<HeatParts>>> = const { RefCell::new(Vec::new()) };
}

fn with_heats<T>(handle: u32, f: impl FnOnce(&mut HeatParts) -> T) -> Option<T> {
    HEATS.with(|all| all.borrow_mut().get_mut(handle as usize).and_then(|m| m.as_mut()).map(f))
}

/// Parts meshed apart (n handles of tet_new) as one mesh for heat, heat passing where they touch as through one piece
/// or, for the m pairs given (3 numbers each: the two parts' places among the handles and the contact conductance
/// between them, W/(mm²·K)), through that conductance. The parts may be given back after. Returns a handle, or -1 for
/// a handle that holds no model.
///
/// # Safety
/// `handles` has n numbers, `pairs` 3 m (may be null when m is 0).
#[no_mangle]
pub unsafe extern "C" fn tet_heats_new(handles: *const u32, n: u32, pairs: *const f64, m: u32) -> i32 {
    let hs = std::slice::from_raw_parts(handles, n as usize);
    let pr: Vec<(u32, u32, f64)> = if m > 0 && !pairs.is_null() { std::slice::from_raw_parts(pairs, 3 * m as usize).chunks(3).map(|c| (c[0] as u32, c[1] as u32, c[2])).collect() } else { Vec::new() };
    let hc = |a: u32, b: u32| pr.iter().find(|p| (p.0 == a && p.1 == b) || (p.0 == b && p.1 == a)).map_or(f64::INFINITY, |p| p.2);
    let made = TETS.with(|ts| {
        let ts = ts.borrow();
        let models: Option<Vec<&Model>> = hs.iter().map(|&p| ts.get(p as usize).and_then(|m| m.as_ref())).collect();
        models.map(|ms| {
            let parts: Vec<&Tet10> = ms.iter().map(|m| &m.t).collect();
            let h: Vec<f64> = ms.iter().map(|m| m.h).collect();
            HeatParts::new(&parts, &h, &hc)
        })
    });
    let Some(j) = made else { return -1 };
    HEATS.with(|all| {
        let mut all = all.borrow_mut();
        match all.iter().position(|s| s.is_none()) {
            Some(i) => {
                all[i] = Some(j);
                i as i32
            }
            None => {
                all.push(Some(j));
                all.len() as i32 - 1
            }
        }
    })
}

/// As tet_heats_new, current passing between two parts that touch as through one piece, except for the k pairs given
/// in `open` (2 numbers each: the two parts' places among the handles), between which it does not pass at all (a
/// thermal pad or paste between them). Returns a handle, or -1 for a handle that holds no model.
///
/// # Safety
/// `handles` has n numbers, `pairs` 3 m, `open` 2 k (either may be null when its count is 0).
#[no_mangle]
pub unsafe extern "C" fn tet_heats_new_with(handles: *const u32, n: u32, pairs: *const f64, m: u32, open: *const f64, k: u32) -> i32 {
    let hs = std::slice::from_raw_parts(handles, n as usize);
    let pr: Vec<(u32, u32, f64)> = if m > 0 && !pairs.is_null() { std::slice::from_raw_parts(pairs, 3 * m as usize).chunks(3).map(|c| (c[0] as u32, c[1] as u32, c[2])).collect() } else { Vec::new() };
    let op: Vec<(u32, u32)> = if k > 0 && !open.is_null() { std::slice::from_raw_parts(open, 2 * k as usize).chunks(2).map(|c| (c[0] as u32, c[1] as u32)).collect() } else { Vec::new() };
    let hc = |a: u32, b: u32| pr.iter().find(|p| (p.0 == a && p.1 == b) || (p.0 == b && p.1 == a)).map_or(f64::INFINITY, |p| p.2);
    let ec = |a: u32, b: u32| if op.iter().any(|p| (p.0 == a && p.1 == b) || (p.0 == b && p.1 == a)) { 0.0 } else { f64::INFINITY };
    let made = TETS.with(|ts| {
        let ts = ts.borrow();
        let models: Option<Vec<&Model>> = hs.iter().map(|&p| ts.get(p as usize).and_then(|m| m.as_ref())).collect();
        models.map(|ms| {
            let parts: Vec<&Tet10> = ms.iter().map(|m| &m.t).collect();
            let h: Vec<f64> = ms.iter().map(|m| m.h).collect();
            HeatParts::new_with(&parts, &h, &hc, Some(&ec))
        })
    });
    let Some(j) = made else { return -1 };
    HEATS.with(|all| {
        let mut all = all.borrow_mut();
        match all.iter().position(|s| s.is_none()) {
            Some(i) => {
                all[i] = Some(j);
                i as i32
            }
            None => {
                all.push(Some(j));
                all.len() as i32 - 1
            }
        }
    })
}

/// tet_current_sigma for parts that touch (one an element over the parts in turn). Returns 1 (0: no such parts).
///
/// # Safety
/// sigma one number an element.
#[no_mangle]
pub unsafe extern "C" fn tet_heats_current_sigma(handle: u32, sigma: *const f64) -> u32 {
    with_heats(handle, |j| {
        let s = std::slice::from_raw_parts(sigma, j.t.el.len()).to_vec();
        j.current_sigma(s);
        1
    })
    .unwrap_or(0)
}

/// tet_current_add for parts that touch (nodes in turn over the parts'). Returns the current's number, or -1 where no
/// conductor joins its ends (-2: no such parts, or no conductivities set).
///
/// # Safety
/// from has nf numbers, to nt.
#[no_mangle]
pub unsafe extern "C" fn tet_heats_current_add(handle: u32, from: *const u32, nf: u32, to: *const u32, nt: u32) -> i32 {
    with_heats(handle, |j| {
        if j.currents.is_none() {
            return -2;
        }
        let (f, t) = (std::slice::from_raw_parts(from, nf as usize), std::slice::from_raw_parts(to, nt as usize));
        j.current_add(f, t).map_or(-1, |i| i as i32)
    })
    .unwrap_or(-2)
}

/// tet_current_solve for parts that touch (the potential one a node in turn). Returns 1 (0: no such parts or current).
///
/// # Safety
/// phi room for one a node, info for 3.
#[no_mangle]
pub unsafe extern "C" fn tet_heats_current_solve(handle: u32, i: u32, tol: f64, max: u32, phi: *mut f64, info: *mut f64) -> u32 {
    with_heats(handle, |j| {
        let Some((p, g, it, ok)) = j.current_solve(i as usize, tol, max as usize) else { return 0 };
        std::slice::from_raw_parts_mut(phi, p.len()).copy_from_slice(&p);
        std::slice::from_raw_parts_mut(info, 3).copy_from_slice(&[g, it as f64, ok as u32 as f64]);
        1
    })
    .unwrap_or(0)
}

/// tet_current_power for parts that touch. Returns 1 (0: no such parts or no currents).
///
/// # Safety
/// phi one number a node, power and density room for one an element.
#[no_mangle]
pub unsafe extern "C" fn tet_heats_current_power(handle: u32, phi: *const f64, power: *mut f64, density: *mut f64) -> u32 {
    with_heats(handle, |j| {
        let ne = j.t.el.len();
        let Some((p, d)) = j.current_power(std::slice::from_raw_parts(phi, j.nodes())) else { return 0 };
        std::slice::from_raw_parts_mut(power, ne).copy_from_slice(&p);
        std::slice::from_raw_parts_mut(density, ne).copy_from_slice(&d);
        1
    })
    .unwrap_or(0)
}

/// tet_heat_made for parts that touch (one an element over the parts in turn). Returns 1 (0: no such parts or no heat
/// problem).
///
/// # Safety
/// q one number an element, qt too (or null).
#[no_mangle]
pub unsafe extern "C" fn tet_heats_made(handle: u32, q: *const f64, qt: *const f64) -> u32 {
    with_heats(handle, |j| {
        let ne = j.t.el.len();
        let qv = std::slice::from_raw_parts(q, ne).to_vec();
        let qtv = if qt.is_null() { Vec::new() } else { std::slice::from_raw_parts(qt, ne).to_vec() };
        j.heat_made(qv, qtv) as u32
    })
    .unwrap_or(0)
}

/// What the parts are, into `out` (6 numbers): all their nodes, boundary faces and elements, the nodes that follow
/// another part, the faces that pass heat through a contact conductance, and the pairs that touch. Returns 1 (0: no
/// such model).
///
/// # Safety
/// `out` has room for 6 numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_heats_info(handle: u32, out: *mut f64) -> u32 {
    with_heats(handle, |j| {
        let o = std::slice::from_raw_parts_mut(out, 6);
        o.copy_from_slice(&[j.nodes() as f64, j.t.faces.len() as f64, j.t.el.len() as f64, j.followers() as f64, j.faces.len() as f64, j.pairs.len() as f64]);
        1
    })
    .unwrap_or(0)
}

/// The pairs that touch into `out`, 4 numbers each: the part followed and the part that follows it (by their places
/// among the handles), the nodes that touch, and the area of its faces whose corners all touch (mm²); then a byte a
/// boundary face in turn into `buried`: 1 where it lies on another part. Returns 1.
///
/// # Safety
/// `out` has room for 4 numbers a pair, `buried` one a face (tet_heats_info).
#[no_mangle]
pub unsafe extern "C" fn tet_heats_pairs(handle: u32, out: *mut f64, buried: *mut u8) -> u32 {
    with_heats(handle, |j| {
        let o = std::slice::from_raw_parts_mut(out, 4 * j.pairs.len());
        for (i, p) in j.pairs.iter().enumerate() {
            o[4 * i..4 * i + 4].copy_from_slice(&[p.to as f64, p.from as f64, p.nodes as f64, p.area]);
        }
        let b = std::slice::from_raw_parts_mut(buried, j.buried.len());
        for (x, &v) in b.iter_mut().zip(&j.buried) {
            *x = v as u8;
        }
        1
    })
    .unwrap_or(0)
}

/// Sets the heat problem. `head` holds the surroundings' temperature for radiation (°C); `mats` 3 numbers a part
/// (conductivity, W/(mm·K); heat capacity, J/(mm³·K); heat made, W/mm³); `faces` 4 a boundary face in turn (film,
/// W/(mm²·K); the film's air, °C; emissivity; heat let in, W/mm²); `fixed` one a node in turn (°C, or NaN: free).
/// Returns 1 (0: no such model).
///
/// # Safety
/// mats 3 a part, faces 4 a face, fixed one a node.
#[no_mangle]
pub unsafe extern "C" fn tet_heats_set(handle: u32, amb: f64, mats: *const f64, faces: *const f64, fixed: *const f64) -> u32 {
    with_heats(handle, |j| {
        let np = j.first.len() - 1;
        let m = std::slice::from_raw_parts(mats, 3 * np);
        let nf = j.t.faces.len();
        let f = std::slice::from_raw_parts(faces, 4 * nf);
        let col = |c: usize| -> Vec<f64> { (0..nf).map(|i| f[4 * i + c]).collect() };
        let mc = |c: usize| -> Vec<f64> { (0..np).map(|i| m[3 * i + c]).collect() };
        let fixed = std::slice::from_raw_parts(fixed, j.nodes());
        j.heat_set(&mc(0), &mc(1), &mc(2), col(0), col(1), col(2), col(3), amb, fixed);
        1
    })
    .unwrap_or(0)
}

/// Radiation between the parts' faces that see one another as tet_heat_radiate, into `out` (3 numbers). Returns 1, or
/// 0 where no face sees another (or no such parts or heat problem).
///
/// # Safety
/// out room for 3.
#[no_mangle]
pub unsafe extern "C" fn tet_heats_radiate(handle: u32, patches: u32, rays: u32, out: *mut f64) -> u32 {
    with_heats(handle, |j| {
        let Some((np, traced, shared)) = j.heat_radiate(patches as usize, rays as usize) else { return 0 };
        std::slice::from_raw_parts_mut(out, 3).copy_from_slice(&[np as f64, traced as f64, shared]);
        1
    })
    .unwrap_or(0)
}

/// The steady temperatures (one a node in turn, °C) from `start`, into `temps`; into `info` (4 numbers) as
/// tet_heat_steady. Returns 1 (0: no such model or no heat problem set).
///
/// # Safety
/// start and temps one number a node, info room for 4.
#[no_mangle]
pub unsafe extern "C" fn tet_heats_steady(handle: u32, start: *const f64, tol: f64, max: u32, temps: *mut f64, info: *mut f64) -> u32 {
    with_heats(handle, |j| {
        let n = j.nodes();
        let Some(s) = j.heat_steady(std::slice::from_raw_parts(start, n), tol, max as usize) else { return 0 };
        std::slice::from_raw_parts_mut(temps, n).copy_from_slice(&s.temps);
        std::slice::from_raw_parts_mut(info, 4).copy_from_slice(&[s.iterations as f64, s.residual, s.newtons as f64, s.converged as u32 as f64]);
        1
    })
    .unwrap_or(0)
}

/// Where the heat goes at `temps` (one a node in turn) into `out` (4 numbers, W) as tet_heat_balance. Returns 1.
///
/// # Safety
/// temps one number a node, out room for 4.
#[no_mangle]
pub unsafe extern "C" fn tet_heats_balance(handle: u32, temps: *const f64, out: *mut f64) -> u32 {
    with_heats(handle, |j| {
        let Some(b) = j.heat_balance(std::slice::from_raw_parts(temps, j.nodes())) else { return 0 };
        std::slice::from_raw_parts_mut(out, 4).copy_from_slice(&b);
        1
    })
    .unwrap_or(0)
}

/// Starts a warm-up as tet_warm_begin. Returns 1 (0: no such model or no heat problem).
///
/// # Safety
/// stops has n numbers (may be null when n is 0).
#[no_mangle]
pub unsafe extern "C" fn tet_heats_warm_begin(handle: u32, end: f64, start: f64, rtol: f64, stops: *const f64, n: u32) -> u32 {
    with_heats(handle, |j| {
        let s = if n > 0 && !stops.is_null() { std::slice::from_raw_parts(stops, n as usize).to_vec() } else { Vec::new() };
        j.warm_begin(end, start, rtol, s) as u32
    })
    .unwrap_or(0)
}

/// Up to n steps of the warm-up as tet_warm_step. Returns 1 while it has further to go.
#[no_mangle]
pub extern "C" fn tet_heats_warm_step(handle: u32, n: u32, tol: f64, max: u32) -> u32 {
    with_heats(handle, |j| j.warm_step(n as usize, tol, max as usize) as u32).unwrap_or(0)
}

/// The warm-up's state into `out` (6 numbers) as tet_warm_state, and where `temps` is not null the temperatures
/// reached (one a node in turn). Returns 1 (0: none under way).
///
/// # Safety
/// out room for 6; temps null or room for one number a node.
#[no_mangle]
pub unsafe extern "C" fn tet_heats_warm_state(handle: u32, out: *mut f64, temps: *mut f64) -> u32 {
    with_heats(handle, |j| {
        let Some(w) = j.warm.as_ref() else { return 0 };
        std::slice::from_raw_parts_mut(out, 6).copy_from_slice(&[w.t, w.steps as f64, w.rejected as f64, w.iterations as f64, w.residual, w.done() as u32 as f64]);
        if !temps.is_null() {
            let x = j.warm_temps().unwrap_or_default();
            std::slice::from_raw_parts_mut(temps, x.len()).copy_from_slice(&x);
        }
        1
    })
    .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn tet_heats_drop(handle: u32) {
    HEATS.with(|all| {
        if let Some(slot) = all.borrow_mut().get_mut(handle as usize) {
            *slot = None;
        }
    });
}

// ---------- parts glued where they touch (kerf_fe::tet::joined) ----------

use kerf_fe::tet::joined::Joined;
use kerf_fe::tet::tet10::Tet10;

/// Parts solved as one: the handles of their models (kept in TETS, which must outlive this), the joined model, and
/// the shell handle whose walls it holds (tet_join_walls).
struct JoinSlot {
    parts: Vec<u32>,
    j: Joined,
    shell: Option<u32>,
}

thread_local! {
    static JOINS: RefCell<Vec<Option<JoinSlot>>> = const { RefCell::new(Vec::new()) };
}

/// f with the joined model under `handle` and its parts' meshes (None: no such model, or a part given back).
fn with_join<T>(handle: u32, f: impl FnOnce(&mut Joined, &[&Tet10]) -> T) -> Option<T> {
    JOINS.with(|js| {
        let mut js = js.borrow_mut();
        let slot = js.get_mut(handle as usize)?.as_mut()?;
        TETS.with(|ts| {
            let ts = ts.borrow();
            let parts: Option<Vec<&Tet10>> = slot.parts.iter().map(|&p| ts.get(p as usize).and_then(|m| m.as_ref()).map(|m| &m.t)).collect();
            parts.map(|ps| f(&mut slot.j, &ps))
        })
    })
}

/// Parts meshed apart (n handles of tet_new) as one model, glued where they touch (Joined::new: each part's nodes
/// within a share of its lattice spacing of the faces of a part of coarser lattice, facing them, follow them). Returns
/// a handle, or -1 for a handle that holds no model.
///
/// # Safety
/// `handles` has n numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_join(handles: *const u32, n: u32) -> i32 {
    let hs = std::slice::from_raw_parts(handles, n as usize).to_vec();
    let made = TETS.with(|ts| {
        let ts = ts.borrow();
        let models: Option<Vec<&Model>> = hs.iter().map(|&p| ts.get(p as usize).and_then(|m| m.as_ref())).collect();
        models.map(|ms| {
            let parts: Vec<&Tet10> = ms.iter().map(|m| &m.t).collect();
            let h: Vec<f64> = ms.iter().map(|m| m.h).collect();
            Joined::new(&parts, &h)
        })
    });
    let Some(j) = made else { return -1 };
    JOINS.with(|js| {
        let mut js = js.borrow_mut();
        let slot = Some(JoinSlot { parts: hs, j, shell: None });
        match js.iter().position(|s| s.is_none()) {
            Some(i) => {
                js[i] = slot;
                i as i32
            }
            None => {
                js.push(slot);
                js.len() as i32 - 1
            }
        }
    })
}

/// What the joined model is, into `out` (4 numbers): all the parts' nodes, the nodes that touch another part's face
/// or are inside it, the pairs of parts glued, and the unknowns tied (0 before tet_join_hold). Returns 1 (0: no such
/// model).
///
/// # Safety
/// `out` has room for 4 numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_join_info(handle: u32, out: *mut f64) -> u32 {
    with_join(handle, |j, _| {
        let o = std::slice::from_raw_parts_mut(out, 4);
        o.copy_from_slice(&[j.nodes() as f64, (j.touches.len() + j.inside.len()) as f64, j.pairs.len() as f64, j.ties().len() as f64]);
        1
    })
    .unwrap_or(0)
}

/// The pairs glued into `out`, 4 numbers each: the part followed and the part that follows it (by their places in the
/// handles given), the nodes tied, and the area of its faces whose corners are all tied (mm²). Returns 1.
///
/// # Safety
/// `out` has room for 4 numbers a pair (tet_join_info).
#[no_mangle]
pub unsafe extern "C" fn tet_join_pairs(handle: u32, out: *mut f64) -> u32 {
    with_join(handle, |j, _| {
        let o = std::slice::from_raw_parts_mut(out, 4 * j.pairs.len());
        for (i, p) in j.pairs.iter().enumerate() {
            o[4 * i..4 * i + 4].copy_from_slice(&[p.to as f64, p.from as f64, p.nodes as f64, p.area]);
        }
        1
    })
    .unwrap_or(0)
}

/// A byte a node over all the parts' nodes in turn into `out`: 1 where it touches another part's face or is inside it
/// (glued there).
/// Returns 1.
///
/// # Safety
/// `out` has room for all the parts' nodes.
#[no_mangle]
pub unsafe extern "C" fn tet_join_touched(handle: u32, out: *mut u8) -> u32 {
    with_join(handle, |j, _| {
        let o = std::slice::from_raw_parts_mut(out, j.nodes());
        o.fill(0);
        for t in &j.touches {
            o[t.node as usize] = 1;
        }
        for t in &j.inside {
            o[t.node as usize] = 1;
        }
        1
    })
    .unwrap_or(0)
}

/// Where the parts touch, node by node, into `out` (3 numbers a tie: the node, over all the parts' nodes, the part it
/// is glued to, by its place in the handles given, and 1 where it is inside that part, drawn overlapping it, else 0):
/// each node on another part's face, then each inside one. Returns 1.
///
/// # Safety
/// `out` has room for 3 numbers a node that touches (tet_join_info).
#[no_mangle]
pub unsafe extern "C" fn tet_join_ties(handle: u32, out: *mut f64) -> u32 {
    with_join(handle, |j, _| {
        let o = std::slice::from_raw_parts_mut(out, 3 * (j.touches.len() + j.inside.len()));
        let all = j.touches.iter().map(|t| (t.node, t.part, 0.0)).chain(j.inside.iter().map(|t| (t.node, t.part, 1.0)));
        for (i, (n, p, inside)) in all.enumerate() {
            o[3 * i] = n as f64;
            o[3 * i + 1] = p as f64;
            o[3 * i + 2] = inside;
        }
        1
    })
    .unwrap_or(0)
}

/// Holds the unknowns marked 1 in `held` (3 a node over all the parts' nodes), ties the rest where the parts touch,
/// and builds the preconditioner. Returns 1.
///
/// # Safety
/// `held` is 3 × all the parts' nodes bytes.
#[no_mangle]
pub unsafe extern "C" fn tet_join_hold(handle: u32, held: *const u8) -> u32 {
    with_join(handle, |j, parts| {
        let h = std::slice::from_raw_parts(held, 3 * j.nodes());
        j.hold(parts, h.iter().map(|&b| b != 0).collect());
        1
    })
    .unwrap_or(0)
}

/// y = Tᵀ·K·T·x, the parts' stiffness glued (3 a node; not masked: a held unknown's entry is the force that holds it,
/// a tied one's nothing). Returns 1.
///
/// # Safety
/// x and y are 3 × all the parts' nodes numbers each.
#[no_mangle]
pub unsafe extern "C" fn tet_join_apply(handle: u32, x: *const f64, y: *mut f64) -> u32 {
    with_join(handle, |j, parts| {
        let n = 3 * j.nodes();
        j.apply(parts, std::slice::from_raw_parts(x, n), std::slice::from_raw_parts_mut(y, n));
        1
    })
    .unwrap_or(0)
}

/// The loads b with those on tied nodes handed to the nodes they follow (Tᵀ·b), into out. Returns 1.
///
/// # Safety
/// b and out are 3 × all the parts' nodes numbers each.
#[no_mangle]
pub unsafe extern "C" fn tet_join_fold(handle: u32, b: *const f64, out: *mut f64) -> u32 {
    with_join(handle, |j, _| {
        let n = 3 * j.nodes();
        let f = j.fold(std::slice::from_raw_parts(b, n));
        std::slice::from_raw_parts_mut(out, n).copy_from_slice(&f);
        1
    })
    .unwrap_or(0)
}

/// Starts the solve as tet_start, over all the parts' unknowns. Returns 1 (0: no such model or not held).
///
/// # Safety
/// b and x0 are 3 × all the parts' nodes numbers each (x0 may be null).
#[no_mangle]
pub unsafe extern "C" fn tet_join_start(handle: u32, b: *const f64, x0: *const f64, tol: f64, max: u32) -> u32 {
    with_join(handle, |j, parts| {
        if j.levels().is_empty() {
            return 0;
        }
        let n = 3 * j.nodes();
        let b = std::slice::from_raw_parts(b, n).to_vec();
        let x = if x0.is_null() { vec![0.0; n] } else { std::slice::from_raw_parts(x0, n).to_vec() };
        j.start(parts, &b, &x, tol, max as usize);
        1
    })
    .unwrap_or(0)
}

/// Up to n iterations of the solve; 1 while it has more to do, 0 once done.
#[no_mangle]
pub extern "C" fn tet_join_step(handle: u32, n: u32) -> u32 {
    with_join(handle, |j, parts| j.step(parts, n as usize) as u32).unwrap_or(0)
}

/// The solve so far into `out` (4 numbers, as tet_state) and its movements into `u` (3 a node over all the parts'
/// nodes, the tied ones from those they follow) unless u is null. Returns 1.
///
/// # Safety
/// out has room for 4 numbers, u (when not null) for 3 × all the parts' nodes.
#[no_mangle]
pub unsafe extern "C" fn tet_join_state(handle: u32, out: *mut f64, u: *mut f64) -> u32 {
    with_join(handle, |j, _| {
        let levels = j.levels().len() as f64;
        let Some((it, res, ok, x)) = j.state() else { return 0 };
        std::slice::from_raw_parts_mut(out, 4).copy_from_slice(&[it as f64, res, ok as u32 as f64, levels]);
        if !u.is_null() {
            std::slice::from_raw_parts_mut(u, x.len()).copy_from_slice(&x);
        }
        1
    })
    .unwrap_or(0)
}

/// rho (a number an element over all the parts' elements in turn) split part by part.
fn per_part(parts: &[&Tet10], rho: &[f64]) -> Vec<Vec<f64>> {
    let mut o = 0;
    parts
        .iter()
        .map(|t| {
            let r = rho[o..o + t.el.len()].to_vec();
            o += t.el.len();
            r
        })
        .collect()
}

/// The elements of all the parts.
fn all_elements(parts: &[&Tet10]) -> usize {
    parts.iter().map(|t| t.el.len()).sum()
}

/// Starts the search for the k lowest natural frequencies of the parts glued and held as tet_join_hold holds them
/// (Joined::modes_start; as tet_modes_start, over all the parts: rho a number an element over all the parts' elements
/// in turn, `under` and `start` 3 × all the parts' nodes each). Returns 1 (0: no such model, no tet_join_hold yet, or
/// walls joined).
///
/// # Safety
/// As said (`under` and `start` may be null).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn tet_join_modes_start(handle: u32, rho: *const f64, under: *const f64, k: u32, start: *const f64, ns: u32, tol: f64, max: u32) -> u32 {
    with_join(handle, |j, parts| {
        if j.levels().is_empty() || j.walls().is_some() {
            return 0;
        }
        let n = 3 * j.nodes();
        let rho = per_part(parts, std::slice::from_raw_parts(rho, all_elements(parts)));
        let under = if under.is_null() { None } else { Some(std::slice::from_raw_parts(under, n)) };
        let st = shapes_at(start, ns, n);
        j.modes_start(parts, rho, under, k as usize, &st, tol, max as usize);
        1
    })
    .unwrap_or(0)
}

/// Starts the search for the k lowest buckling load factors of the loads whose solve left the whole movement u (3 × all
/// the parts' nodes, as tet_join_state gives it) of the parts glued and held as tet_join_hold holds them
/// (Joined::buckle_start; as tet_buckle_start). Returns 1 (0: no such model, no tet_join_hold yet, or walls joined).
///
/// # Safety
/// u is 3 × all the parts' nodes numbers, start (when not null) ns × that.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn tet_join_buckle_start(handle: u32, u: *const f64, reversed: u32, k: u32, start: *const f64, ns: u32, tol: f64, max: u32, most: f64) -> u32 {
    with_join(handle, |j, parts| {
        if j.levels().is_empty() || j.walls().is_some() {
            return 0;
        }
        let n = 3 * j.nodes();
        let st = shapes_at(start, ns, n);
        j.buckle_start(parts, std::slice::from_raw_parts(u, n), reversed != 0, k as usize, &st, tol, max as usize, most);
        1
    })
    .unwrap_or(0)
}

/// Up to n steps of the joined eigen search; 1 while it has more to do, 0 once it is over.
#[no_mangle]
pub extern "C" fn tet_join_eig_step(handle: u32, n: u32) -> u32 {
    with_join(handle, |j, parts| j.eig_step(parts, n as usize) as u32).unwrap_or(0)
}

/// The joined eigen search so far into `out`, as tet_eig_state. Returns k (0: no search).
///
/// # Safety
/// out has room for `room` numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_join_eig_state(handle: u32, out: *mut f64, room: u32) -> u32 {
    with_join(handle, |j, _| {
        let Some((it, res, ok, th)) = j.eig_state() else { return 0 };
        let o = std::slice::from_raw_parts_mut(out, room as usize);
        let head = [it as f64, res, ok as u32 as f64];
        for (i, v) in head.iter().chain(th.iter()).enumerate().take(o.len()) {
            o[i] = *v;
        }
        th.len() as u32
    })
    .unwrap_or(0)
}

/// The joined eigen search's j-th shape into `out`, the tied nodes' movements filled in (3 × all the parts' nodes;
/// Joined::eig_vector). Returns 1 (0: no such shape).
///
/// # Safety
/// out has room for 3 × all the parts' nodes numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_join_eig_vector(handle: u32, j: u32, out: *mut f64) -> u32 {
    with_join(handle, |jm, _| {
        let Some(v) = jm.eig_vector(j as usize) else { return 0 };
        std::slice::from_raw_parts_mut(out, v.len()).copy_from_slice(&v);
        1
    })
    .unwrap_or(0)
}

/// Ends the joined eigen search (its vectors' memory back).
#[no_mangle]
pub extern "C" fn tet_join_eig_drop(handle: u32) {
    with_join(handle, |j, _| j.eig_drop());
}

/// What shaking the supports puts on the parts glued and held as tet_join_hold holds them, and the mass that moves with
/// them (Joined::mass_along; as tet_mass_along over all the parts: rho a number an element over all the parts' elements,
/// mr 9 × all the parts' nodes). Returns 1 (0: no such model).
///
/// # Safety
/// rho has a number an element of all the parts, mr room for 9 × all the parts' nodes, along for 3.
#[no_mangle]
pub unsafe extern "C" fn tet_join_mass_along(handle: u32, rho: *const f64, mr: *mut f64, along: *mut f64) -> u32 {
    with_join(handle, |j, parts| {
        let rho = per_part(parts, std::slice::from_raw_parts(rho, all_elements(parts)));
        let (v, a) = j.mass_along(parts, &rho);
        std::slice::from_raw_parts_mut(mr, v.len()).copy_from_slice(&v);
        std::slice::from_raw_parts_mut(along, 3).copy_from_slice(&a);
        1
    })
    .unwrap_or(0)
}

/// y = M·x over all the parts' nodes, each part's own (Joined::mass_apply: whole movements, the ties not taken).
/// Returns 1 (0: no such model).
///
/// # Safety
/// rho has a number an element of all the parts, x and y 3 × all the parts' nodes each.
#[no_mangle]
pub unsafe extern "C" fn tet_join_mass_apply(handle: u32, rho: *const f64, x: *const f64, y: *mut f64) -> u32 {
    with_join(handle, |j, parts| {
        let n = 3 * j.nodes();
        let rho = per_part(parts, std::slice::from_raw_parts(rho, all_elements(parts)));
        j.mass_apply(parts, &rho, std::slice::from_raw_parts(x, n), std::slice::from_raw_parts_mut(y, n));
        1
    })
    .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn tet_join_drop(handle: u32) {
    tet_join_unwalls(handle);
    JOINS.with(|js| {
        if let Some(slot) = js.borrow_mut().get_mut(handle as usize) {
            *slot = None;
        }
    });
}

// ---------- thin walls and frame members joined to the parts (kerf_fe::tet::walls) ----------

use kerf_fe::shell::model::Entry;
use kerf_fe::tet::walls::{Footing, Spot};

/// Joins the walls under `shell` (shell_new or shell_new_bars, not held) to the parts of the joined model, before
/// tet_join_hold: the walls' model moves into the joined model (the shell handle holds nothing till tet_join_unwalls
/// gives it back). `pos` is the walls' nodes (3 a node). `spots` lists `nspots` records of where a wall node may rest
/// on the parts: a wall's node [0, node, its fibre's ends a (3) and b (3), 1 where its share of the wall's edge
/// follows else 0, that share's ends (6)], a member's end [1, node, n, its footprint's points (3n), their weights
/// (n)]. The walls' own supports: `held` (a byte a freedom, 6 a node) at `vals`; their loads `f`; and `ne` entries
/// as shell_hold takes them. Returns 0 when joined, 1 + a wall freedom nothing holds (6·node + freedom; the walls go
/// back to their handle), or -1 for no such model.
///
/// # Safety
/// `pos` is 3 × the walls' nodes numbers, `held` and `vals` and `f` 6 ×; `spots` as said; `eidx` 4 × ne, `evals` ne.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn tet_join_walls(handle: u32, shell: u32, pos: *const f64, spots: *const f64, nspots: u32, held: *const u8, vals: *const f64, f: *const f64, ne: u32, eidx: *const u32, evals: *const f64) -> i32 {
    let ok = JOINS.with(|js| js.borrow().get(handle as usize).is_some_and(|s| s.as_ref().is_some_and(|s| s.shell.is_none())));
    if !ok {
        return -1;
    }
    let Some(model) = crate::shell::take(shell) else { return -1 };
    let nw = model.nodes;
    let p = std::slice::from_raw_parts(pos, 3 * nw);
    // the records, one after another
    let mut list = Vec::with_capacity(nspots as usize);
    let mut at = 0usize;
    let mut rd = |k: usize| -> &[f64] {
        let x = std::slice::from_raw_parts(spots.add(at), k);
        at += k;
        x
    };
    let v3 = |x: &[f64], o: usize| [x[o], x[o + 1], x[o + 2]];
    for _ in 0..nspots {
        let head = rd(2);
        let (kind, node) = (head[0], head[1] as u32);
        if kind == 0.0 {
            let r = rd(13);
            let ends = (r[6] != 0.0).then(|| [v3(r, 7), v3(r, 10)]);
            list.push(Spot { node, foot: Footing::Wall { a: v3(r, 0), b: v3(r, 3), ends } });
        } else {
            let n = rd(1)[0] as usize;
            let pts: Vec<[f64; 3]> = rd(3 * n).chunks(3).map(|c| [c[0], c[1], c[2]]).collect();
            let w = rd(n).to_vec();
            list.push(Spot { node, foot: Footing::Member { pts, w } });
        }
    }
    let h: Vec<bool> = std::slice::from_raw_parts(held, 6 * nw).iter().map(|&b| b != 0).collect();
    let vals = std::slice::from_raw_parts(vals, 6 * nw);
    let f = std::slice::from_raw_parts(f, 6 * nw);
    let ne = ne as usize;
    let entries: Vec<Entry> = if ne > 0 {
        let ix = std::slice::from_raw_parts(eidx, 4 * ne);
        let v = std::slice::from_raw_parts(evals, ne);
        (0..ne).map(|k| Entry { a: ix[4 * k], r: ix[4 * k + 1] as u8, b: ix[4 * k + 2], c: ix[4 * k + 3] as u8, k: v[k] }).collect()
    } else {
        Vec::new()
    };
    let got = JOINS.with(|js| {
        let mut js = js.borrow_mut();
        let slot = js.get_mut(handle as usize).and_then(|s| s.as_mut()).expect("checked");
        TETS.with(|ts| {
            let ts = ts.borrow();
            let parts: Option<Vec<&Tet10>> = slot.parts.iter().map(|&q| ts.get(q as usize).and_then(|m| m.as_ref()).map(|m| &m.t)).collect();
            let Some(parts) = parts else { return Err((model, usize::MAX)) };
            let r = slot.j.attach(&parts, model, p, &list, &h, vals, f, &entries);
            if r.is_ok() {
                slot.shell = Some(shell);
            }
            r
        })
    });
    match got {
        Ok(()) => 0,
        Err((model, dof)) => {
            crate::shell::put(shell, model);
            if dof == usize::MAX {
                -1
            } else {
                1 + dof as i32
            }
        }
    }
}

/// Where each of `n` points (3 a point) would rest on the joined model's parts, as a member's footprint point does
/// (kerf_fe::tet::walls::probe; of faces as near, the one most along the point's way, 3 a point in `ways`, or null),
/// 5 numbers a point into `out`: the part (by its place in the handles given; −1: none), how far it is from where it
/// rests (mm), and the outward normal of the face it rests on (0 inside a part). Returns 1 (0: no such model).
///
/// # Safety
/// `pts` is 3n numbers, `ways` 3n or null; `out` has room for 5n.
#[no_mangle]
pub unsafe extern "C" fn tet_join_probe(handle: u32, pts: *const f64, ways: *const f64, n: u32, out: *mut f64) -> u32 {
    let n = n as usize;
    let p: &[f64] = if n > 0 { std::slice::from_raw_parts(pts, 3 * n) } else { &[] };
    let w: &[f64] = if n > 0 && !ways.is_null() { std::slice::from_raw_parts(ways, 3 * n) } else { &[] };
    match with_join(handle, |j, parts| j.probe(parts, p, w)) {
        Some(r) => {
            if n > 0 {
                std::slice::from_raw_parts_mut(out, 5 * n).copy_from_slice(&r);
            }
            1
        }
        None => 0,
    }
}

/// The walls joined, into `out` (3 numbers): the wall nodes that rest on the parts, the walls' freedoms that follow
/// them, and the shell handle the walls came from. Returns 1 (0: no such model, or no walls).
///
/// # Safety
/// `out` has room for 3 numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_join_wall_info(handle: u32, out: *mut f64) -> u32 {
    JOINS.with(|js| {
        let js = js.borrow();
        let Some(slot) = js.get(handle as usize).and_then(|s| s.as_ref()) else { return 0 };
        let (Some(w), Some(sh)) = (slot.j.walls(), slot.shell) else { return 0 };
        std::slice::from_raw_parts_mut(out, 3).copy_from_slice(&[w.rests.len() as f64, w.rows.len() as f64, sh as f64]);
        1
    })
}

/// The wall nodes that rest on the parts, 4 numbers each into `out`: the node, the part (by its place in the handles
/// given), how far the point it follows is from where it rests (mm), and 1 where it rests inside the part (not on its
/// face). Returns 1.
///
/// # Safety
/// `out` has room for 4 numbers a node resting (tet_join_wall_info).
#[no_mangle]
pub unsafe extern "C" fn tet_join_wall_rests(handle: u32, out: *mut f64) -> u32 {
    JOINS.with(|js| {
        let js = js.borrow();
        let Some(w) = js.get(handle as usize).and_then(|s| s.as_ref()).and_then(|s| s.j.walls()) else { return 0 };
        let o = std::slice::from_raw_parts_mut(out, 4 * w.rests.len());
        for (i, r) in w.rests.iter().enumerate() {
            o[4 * i..4 * i + 4].copy_from_slice(&[r.node as f64, r.part as f64, r.gap, r.inside as u32 as f64]);
        }
        1
    })
}

/// The walls' movement (6 a wall node) for the parts' movement `u` (3 a node over all the parts' nodes, as
/// tet_join_state gives it) into `out`. Returns 1.
///
/// # Safety
/// `u` is 3 × all the parts' nodes numbers; `out` has room for 6 × the walls' nodes.
#[no_mangle]
pub unsafe extern "C" fn tet_join_wall_moves(handle: u32, u: *const f64, out: *mut f64) -> u32 {
    JOINS.with(|js| {
        let js = js.borrow();
        let Some(slot) = js.get(handle as usize).and_then(|s| s.as_ref()) else { return 0 };
        let Some(w) = slot.j.walls() else { return 0 };
        let m = w.moves(std::slice::from_raw_parts(u, 3 * slot.j.nodes()));
        std::slice::from_raw_parts_mut(out, m.len()).copy_from_slice(&m);
        1
    })
}

/// Gives the walls' model back to the shell handle it came from (held as joined: their supports and what followed
/// the parts held, factored), the parts then solving alone (tet_join_hold again). Returns that handle, or -1 where
/// the model has no walls.
#[no_mangle]
pub extern "C" fn tet_join_unwalls(handle: u32) -> i32 {
    let back = JOINS.with(|js| {
        let mut js = js.borrow_mut();
        let slot = js.get_mut(handle as usize).and_then(|s| s.as_mut())?;
        let sh = slot.shell.take()?;
        slot.j.detach().map(|m| (sh, m))
    });
    match back {
        Some((sh, m)) => {
            crate::shell::put(sh, m);
            sh as i32
        }
        None => -1,
    }
}

/// A byte a boundary face over all the parts' faces in turn into `out`: 1 where it lies on another part (inside the
/// assembly, glued). Returns 1.
///
/// # Safety
/// `out` has room for all the parts' boundary faces.
#[no_mangle]
pub unsafe extern "C" fn tet_join_buried(handle: u32, out: *mut u8) -> u32 {
    with_join(handle, |j, _| {
        let n: usize = j.buried.iter().map(|b| b.len()).sum();
        let o = std::slice::from_raw_parts_mut(out, n);
        let mut i = 0;
        for b in &j.buried {
            for &x in b {
                o[i] = x as u8;
                i += 1;
            }
        }
        1
    })
    .unwrap_or(0)
}

/// How many levels the joined model's preconditioner has (the quadratic unknowns', then the corners' and their
/// coarser ones); 0 before tet_join_hold, or for no such model.
#[no_mangle]
pub extern "C" fn tet_join_levels(handle: u32) -> u32 {
    with_join(handle, |j, _| j.levels().len() as u32).unwrap_or(0)
}

/// Makes the pairs of parts given touch in contact rather than glued (Joined::contacts): `pairs` holds 4 numbers a
/// pair, the two parts (by their places in the handles given), their friction (Infinity: never sliding) and whether
/// they may lift off (1) or not (0); gaps within `adjust` mm are taken as nothing. tet_join_hold after. Returns how many
/// contact nodes.
///
/// # Safety
/// `pairs` has 4 × n numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_join_contacts(handle: u32, pairs: *const f64, n: u32, adjust: f64) -> u32 {
    let p = std::slice::from_raw_parts(pairs, 4 * n as usize);
    let list: Vec<(u32, u32, f64, bool)> = p.chunks(4).map(|q| (q[0] as u32, q[1] as u32, q[2], q[3] != 0.0)).collect();
    with_join(handle, |j, parts| j.contacts(parts, &list, adjust) as u32).unwrap_or(0)
}

/// The contact nodes into `out`, 7 numbers each: the node (over all the parts' nodes), the part it presses on, its
/// normal (3, out of its own part), its share of the area (mm²) and its gap at the start (mm). Returns 1.
///
/// # Safety
/// `out` has room for 7 numbers a contact node.
#[no_mangle]
pub unsafe extern "C" fn tet_join_contact_info(handle: u32, out: *mut f64) -> u32 {
    with_join(handle, |j, _| {
        let o = std::slice::from_raw_parts_mut(out, 7 * j.contact.len());
        for (i, c) in j.contact.iter().enumerate() {
            o[7 * i..7 * i + 7].copy_from_slice(&[c.node as f64, c.part as f64, c.n[0], c.n[1], c.n[2], c.d, c.g0]);
        }
        1
    })
    .unwrap_or(0)
}

/// What the contact does at each node (Joined::contact_read) from the movements u (as tet_join_state gives them) and
/// the loads b (as tet_join_start took them), 8 numbers a node into `out`. Returns 1.
///
/// # Safety
/// u and b are 3 × all the parts' nodes numbers each; out has room for 8 a contact node.
#[no_mangle]
pub unsafe extern "C" fn tet_join_contact_read(handle: u32, u: *const f64, b: *const f64, out: *mut f64) -> u32 {
    with_join(handle, |j, parts| {
        let n = 3 * j.nodes();
        let r = j.contact_read(parts, std::slice::from_raw_parts(u, n), std::slice::from_raw_parts(b, n));
        std::slice::from_raw_parts_mut(out, r.len()).copy_from_slice(&r);
        1
    })
    .unwrap_or(0)
}

/// One round of the contact nodes' states from what a solve read (Joined::contact_update: `gap` mm, `pull` N/mm²,
/// `stiff` N/mm²): into `out` (2 numbers) how many changed (tet_join_hold again before solving when any did) and how far
/// the friction moved. Returns 1.
///
/// # Safety
/// `read` has 8 numbers a contact node (tet_join_contact_read); out has room for 2.
#[no_mangle]
pub unsafe extern "C" fn tet_join_contact_update(handle: u32, read: *const f64, gap: f64, pull: f64, stiff: f64, out: *mut f64) -> u32 {
    with_join(handle, |j, _| {
        let r = std::slice::from_raw_parts(read, 8 * j.contact.len()).to_vec();
        let (changed, moved) = j.contact_update(&r, gap, pull, stiff);
        std::slice::from_raw_parts_mut(out, 2).copy_from_slice(&[changed as f64, moved]);
        1
    })
    .unwrap_or(0)
}

/// The contact nodes' states (0 stuck, 1 sliding, 2 apart) into `states`, and their friction forces (3 a node) into
/// `friction` unless null. Returns 1.
///
/// # Safety
/// `states` has room for a byte a contact node, `friction` (when not null) for 3 numbers a node.
#[no_mangle]
pub unsafe extern "C" fn tet_join_contact_states(handle: u32, states: *mut u8, friction: *mut f64) -> u32 {
    with_join(handle, |j, _| {
        let s = j.contact_states();
        std::slice::from_raw_parts_mut(states, s.len()).copy_from_slice(s);
        if !friction.is_null() {
            let f = j.contact_friction();
            std::slice::from_raw_parts_mut(friction, f.len()).copy_from_slice(f);
        }
        1
    })
    .unwrap_or(0)
}

/// Scales the sliding contact nodes' friction forces by k (Joined::contact_scale: the loads scaled by k, the answer
/// with them). Returns 1.
#[no_mangle]
pub extern "C" fn tet_join_contact_scale(handle: u32, k: f64) -> u32 {
    with_join(handle, |j, _| {
        j.contact_scale(k);
        1
    })
    .unwrap_or(0)
}

/// Sets the contact nodes' states (0 stuck, 1 sliding, 2 apart) and friction forces (3 a node); tet_join_hold after.
/// Returns 1.
///
/// # Safety
/// `states` has a byte a contact node, `friction` 3 numbers a node.
#[no_mangle]
pub unsafe extern "C" fn tet_join_contact_set(handle: u32, states: *const u8, friction: *const f64) -> u32 {
    with_join(handle, |j, _| {
        let n = j.contact.len();
        let s = std::slice::from_raw_parts(states, n).to_vec();
        let f = std::slice::from_raw_parts(friction, 3 * n).to_vec();
        j.set_contact(&s, &f);
        1
    })
    .unwrap_or(0)
}

/// Holds the parts that nothing holds but contacts that do not hold them all ways (Joined::contact_hold_loose):
/// `held` as tet_join_hold takes it; into `out` six numbers for each group so held, the contact nodes pinned to hold
/// it (−1 past them). Returns how many groups (tet_join_hold after, when any).
///
/// # Safety
/// `held` is 3 × all the parts' nodes bytes; out has room for 6 numbers a part.
#[no_mangle]
pub unsafe extern "C" fn tet_join_contact_loose(handle: u32, held: *const u8, out: *mut f64) -> u32 {
    with_join(handle, |j, parts| {
        let h: Vec<bool> = std::slice::from_raw_parts(held, 3 * j.nodes()).iter().map(|&b| b != 0).collect();
        let got = j.contact_hold_loose(parts, &h);
        let o = std::slice::from_raw_parts_mut(out, 6 * got.len());
        o.fill(-1.0);
        for (i, g) in got.iter().enumerate() {
            for (k, &c) in g.iter().take(6).enumerate() {
                o[6 * i + k] = c as f64;
            }
        }
        got.len() as u32
    })
    .unwrap_or(0)
}

/// Holds the contact nodes given (by their places among the contact nodes, n of them) stuck for good
/// (Joined::contact_fix); tet_join_hold after. Returns 1.
///
/// # Safety
/// `list` has n numbers.
#[no_mangle]
pub unsafe extern "C" fn tet_join_contact_fix(handle: u32, list: *const u32, n: u32) -> u32 {
    with_join(handle, |j, _| {
        let l = std::slice::from_raw_parts(list, n as usize);
        if l.iter().any(|&c| c as usize >= j.contact.len()) {
            return 0;
        }
        j.contact_fix(l);
        1
    })
    .unwrap_or(0)
}
