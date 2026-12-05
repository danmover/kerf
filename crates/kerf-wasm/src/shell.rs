//! Thin walls as shells (kerf_fe::shell) for today's app: a study's walls kept under a handle, their equations held
//! and factored once, then solved, and each triangle's strains, the forces at the nodes and the stiffness against
//! buckling read back. The study itself (where the walls are, their loads, holds and plies) stays in TypeScript
//! (src/analysis/fe/shells.ts). Vectors are 6 numbers a node (three moves, three turns) unless said. The walls'
//! triangles are laid here too (remesh_*).

use std::cell::RefCell;

use kerf_fe::shell::element::{Section, V3};
use kerf_fe::shell::model::{Entry, ShellModel};
use kerf_fe::shell::remesh::{remesh, size_field, Surface};

thread_local! {
    static SHELLS: RefCell<Vec<Option<ShellModel>>> = const { RefCell::new(Vec::new()) };
}

fn with_shell<T>(handle: u32, f: impl FnOnce(&mut ShellModel) -> T) -> Option<T> {
    SHELLS.with(|all| all.borrow_mut().get_mut(handle as usize).and_then(|m| m.as_mut()).map(f))
}

/// Numbers a triangle's section takes: its stretching, coupling and bending stiffness (9 each, row-major, about the
/// face the corners lie on), where the middle of the wall lies from that face along its normal, and G·t.
const SEC: usize = 29;

/// Makes the walls. `head` holds 4 numbers: nodes, triangles, whether `dirs` is given (1: each triangle's corners'
/// surface normals, 9 numbers a triangle) and how many pairs `links` holds (nodes the study joins). `pos` is 3 numbers
/// a node, `tris` 3 a triangle, `secs` SEC a triangle. Returns a handle.
///
/// # Safety
/// Each pointer is to as many numbers as `head` says (`dirs` and `links` may be null when there are none).
#[no_mangle]
pub unsafe extern "C" fn shell_new(head: *const f64, pos: *const f64, tris: *const u32, dirs: *const f64, secs: *const f64, links: *const u32) -> i32 {
    keep(make(std::slice::from_raw_parts(head, 4), pos, tris, dirs, secs, links, &[], &[]))
}

/// shell_new with frame members: `head` holds a fifth number, how many members `bars` lists (their two nodes each),
/// and `kb` holds each member's stiffness in world axes (144 numbers a member, row-major, its first node's six
/// freedoms then its second's).
///
/// # Safety
/// As shell_new; `bars` 2 numbers a member and `kb` 144 (both may be null when there are none).
#[no_mangle]
pub unsafe extern "C" fn shell_new_bars(head: *const f64, pos: *const f64, tris: *const u32, dirs: *const f64, secs: *const f64, links: *const u32, bars: *const u32, kb: *const f64) -> i32 {
    let h = std::slice::from_raw_parts(head, 5);
    let nb = h[4] as usize;
    let (b, k): (Vec<[u32; 2]>, &[f64]) = if nb > 0 && !bars.is_null() && !kb.is_null() {
        (std::slice::from_raw_parts(bars, 2 * nb).chunks(2).map(|c| [c[0], c[1]]).collect(), std::slice::from_raw_parts(kb, 144 * nb))
    } else {
        (Vec::new(), &[])
    };
    keep(make(&h[..4], pos, tris, dirs, secs, links, &b, k))
}

#[allow(clippy::too_many_arguments)]
unsafe fn make(h: &[f64], pos: *const f64, tris: *const u32, dirs: *const f64, secs: *const f64, links: *const u32, bars: &[[u32; 2]], kb: &[f64]) -> ShellModel {
    let (nn, nt, given, nl) = (h[0] as usize, h[1] as usize, h[2] != 0.0, h[3] as usize);
    let p = std::slice::from_raw_parts(pos, 3 * nn);
    let t: Vec<[u32; 3]> = std::slice::from_raw_parts(tris, 3 * nt).chunks(3).map(|c| [c[0], c[1], c[2]]).collect();
    let d: Option<Vec<[V3; 3]>> = if given && !dirs.is_null() {
        Some(std::slice::from_raw_parts(dirs, 9 * nt).chunks(9).map(|c| [[c[0], c[1], c[2]], [c[3], c[4], c[5]], [c[6], c[7], c[8]]]).collect())
    } else {
        None
    };
    let s: Vec<Section> = std::slice::from_raw_parts(secs, SEC * nt)
        .chunks(SEC)
        .map(|c| {
            let nine = |o: usize| -> [f64; 9] { std::array::from_fn(|i| c[o + i]) };
            Section { a: nine(0), b: nine(9), d: nine(18), off: c[27], gt: c[28] }
        })
        .collect();
    let l: Vec<(u32, u32)> = if nl > 0 && !links.is_null() { std::slice::from_raw_parts(links, 2 * nl).chunks(2).map(|c| (c[0], c[1])).collect() } else { Vec::new() };
    ShellModel::with_bars(p, &t, d.as_deref(), &s, &l, bars, kb)
}

/// The model under a handle taken out (the handle holds nothing till it is put back), for a joined model to keep.
pub(crate) fn take(handle: u32) -> Option<ShellModel> {
    SHELLS.with(|all| all.borrow_mut().get_mut(handle as usize).and_then(|m| m.take()))
}

/// A model put back under its handle.
pub(crate) fn put(handle: u32, m: ShellModel) {
    SHELLS.with(|all| {
        let mut all = all.borrow_mut();
        let i = handle as usize;
        if all.len() <= i {
            all.resize_with(i + 1, || None);
        }
        all[i] = Some(m);
    })
}

fn keep(m: ShellModel) -> i32 {
    SHELLS.with(|all| {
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

/// Writes 4 numbers: the scale held freedoms and joins take (the triangles' mean stiffness along their moves), the
/// factor's supernodes, its numbers, and the multiplications its making takes. Returns 1.
///
/// # Safety
/// `out` has room for 4 numbers.
#[no_mangle]
pub unsafe extern "C" fn shell_info(handle: u32, out: *mut f64) -> u32 {
    with_shell(handle, |m| {
        let o = std::slice::from_raw_parts_mut(out, 4);
        let (sn, ln) = m.factor_size();
        o[0] = m.scale;
        o[1] = sn as f64;
        o[2] = ln as f64;
        o[3] = m.work().0;
        1
    })
    .unwrap_or(0)
}

/// Each freedom's stiffness from the triangles alone. Returns 1.
///
/// # Safety
/// `out` has room for 6 × nodes numbers.
#[no_mangle]
pub unsafe extern "C" fn shell_diag(handle: u32, out: *mut f64) -> u32 {
    with_shell(handle, |m| {
        std::slice::from_raw_parts_mut(out, 6 * m.nodes).copy_from_slice(&m.diag);
        1
    })
    .unwrap_or(0)
}

/// Holds the freedoms marked 1 in `fixed` (6 a node), adds `n` entries (`idx` 4 numbers each: node a, its freedom,
/// node b, its freedom; `val` one each, added at (a, b) and its mirror) and factors. Returns −1, or the first freedom
/// with nothing to stop it (6·node + freedom), or −2 when there is no such model.
///
/// # Safety
/// `fixed` is 6 × nodes bytes; `idx` 4n numbers and `val` n.
#[no_mangle]
pub unsafe extern "C" fn shell_hold(handle: u32, fixed: *const u8, n: u32, idx: *const u32, val: *const f64) -> i32 {
    with_shell(handle, |m| {
        let f: Vec<bool> = std::slice::from_raw_parts(fixed, 6 * m.nodes).iter().map(|&b| b != 0).collect();
        let n = n as usize;
        let entries: Vec<Entry> = if n > 0 {
            let ix = std::slice::from_raw_parts(idx, 4 * n);
            let v = std::slice::from_raw_parts(val, n);
            (0..n).map(|k| Entry { a: ix[4 * k], r: ix[4 * k + 1] as u8, b: ix[4 * k + 2], c: ix[4 * k + 3] as u8, k: v[k] }).collect()
        } else {
            Vec::new()
        };
        match m.hold(&f, &entries) {
            Ok(()) => -1,
            Err(dof) => dof as i32,
        }
    })
    .unwrap_or(-2)
}

/// What holding the held freedoms at `vals` puts on the free ones (−K·u there; 0 on the held). Returns 1.
///
/// # Safety
/// `vals` and `out` are 6 × nodes numbers each.
#[no_mangle]
pub unsafe extern "C" fn shell_held_load(handle: u32, vals: *const f64, out: *mut f64) -> u32 {
    with_shell(handle, |m| {
        let v = std::slice::from_raw_parts(vals, 6 * m.nodes);
        std::slice::from_raw_parts_mut(out, 6 * m.nodes).copy_from_slice(&m.held_load(v));
        1
    })
    .unwrap_or(0)
}

/// Solves the held equations for `x` in place. Returns 1 (0 when not held yet).
///
/// # Safety
/// `x` is 6 × nodes numbers.
#[no_mangle]
pub unsafe extern "C" fn shell_solve(handle: u32, x: *mut f64) -> u32 {
    with_shell(handle, |m| {
        if !m.held() {
            return 0;
        }
        m.solve(std::slice::from_raw_parts_mut(x, 6 * m.nodes));
        1
    })
    .unwrap_or(0)
}

/// The forces the triangles carry at the nodes, K·u. Returns 1.
///
/// # Safety
/// `u` and `out` are 6 × nodes numbers each.
#[no_mangle]
pub unsafe extern "C" fn shell_internal(handle: u32, u: *const f64, out: *mut f64) -> u32 {
    with_shell(handle, |m| {
        let f = m.internal(std::slice::from_raw_parts(u, 6 * m.nodes));
        std::slice::from_raw_parts_mut(out, 6 * m.nodes).copy_from_slice(&f);
        1
    })
    .unwrap_or(0)
}

/// Each triangle's strains and curvatures at its corners and centre (24 numbers a triangle). Returns 1.
///
/// # Safety
/// `u` is 6 × nodes numbers; `out` has room for 24 × triangles.
#[no_mangle]
pub unsafe extern "C" fn shell_strains(handle: u32, u: *const f64, out: *mut f64) -> u32 {
    with_shell(handle, |m| {
        let s = m.strains(std::slice::from_raw_parts(u, 6 * m.nodes));
        std::slice::from_raw_parts_mut(out, s.len()).copy_from_slice(&s);
        1
    })
    .unwrap_or(0)
}

/// Each triangle's axes (9 numbers a triangle, rows x, y, z), which its strains are in. Returns 1.
///
/// # Safety
/// `out` has room for 9 × triangles.
#[no_mangle]
pub unsafe extern "C" fn shell_frames(handle: u32, out: *mut f64) -> u32 {
    with_shell(handle, |m| {
        let f = m.frames();
        std::slice::from_raw_parts_mut(out, f.len()).copy_from_slice(&f);
        1
    })
    .unwrap_or(0)
}

/// The walls' stiffness against buckling under in-plane forces `n` (3 a triangle, in its axes). Returns 1.
///
/// # Safety
/// `n` is 3 × triangles numbers.
#[no_mangle]
pub unsafe extern "C" fn shell_buckling(handle: u32, n: *const f64) -> u32 {
    with_shell(handle, |m| {
        let k = m.tris.len();
        m.buckling(std::slice::from_raw_parts(n, 3 * k));
        1
    })
    .unwrap_or(0)
}

/// Whether the walls stand `lambda` times their loads without buckling (ShellModel::stands): 1 they do, 0 some load
/// factor up to it buckles them, 2 not held yet or no buckling stiffness given.
#[no_mangle]
pub extern "C" fn shell_stands(handle: u32, lambda: f64) -> u32 {
    with_shell(handle, |m| match m.stands(lambda) {
        Some(true) => 1,
        Some(false) => 0,
        None => 2,
    })
    .unwrap_or(2)
}

/// y = Kg·x with the stiffness shell_buckling made. Returns 1.
///
/// # Safety
/// `x` and `y` are 6 × nodes numbers each.
#[no_mangle]
pub unsafe extern "C" fn shell_buckling_mul(handle: u32, x: *const f64, y: *mut f64) -> u32 {
    with_shell(handle, |m| {
        let n = 6 * m.nodes;
        m.buckling_mul(std::slice::from_raw_parts(x, n), std::slice::from_raw_parts_mut(y, n));
        1
    })
    .unwrap_or(0)
}

// ---------- large deflection: imperfect walls' path past their buckling load (kerf_fe::shell, kerf_fe::path) ----------

/// Draws the walls off true by amp times `shape` (6 a node: moves and turns), strain-free (ShellModel::imperfect); amp
/// 0 draws them as they were. Returns 1 (0: no such model).
///
/// # Safety
/// shape is 6 × nodes numbers.
#[no_mangle]
pub unsafe extern "C" fn shell_imperfect(handle: u32, shape: *const f64, amp: f64) -> u32 {
    with_shell(handle, |m| {
        let n = 6 * m.nodes;
        m.imperfect(std::slice::from_raw_parts(shape, n), amp);
        1
    })
    .unwrap_or(0)
}

/// Begins a large-deflection path under the loads b (6 a node; ShellModel::large_begin), held as shell_hold holds the
/// walls: by the load to the factor `first`, then in how far node `ctrl` moves along `dir` (3 numbers, a unit), to the
/// factor `upto`, until that node has moved `far` (mm), or past a collapse; each step settled to a residual of tol of
/// the loads. Returns 1 (0: no such model, or not held yet).
///
/// # Safety
/// b is 6 × nodes numbers, dir 3.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn shell_large_begin(handle: u32, b: *const f64, ctrl: u32, dir: *const f64, first: f64, upto: f64, far: f64, tol: f64) -> u32 {
    with_shell(handle, |m| {
        if !m.held() || ctrl as usize >= m.nodes {
            return 0;
        }
        let n = 6 * m.nodes;
        let d = std::slice::from_raw_parts(dir, 3);
        m.large_begin(std::slice::from_raw_parts(b, n), ctrl as usize, [d[0], d[1], d[2]], first, upto, far, tol);
        1
    })
    .unwrap_or(0)
}

/// Up to n Newton iterations of the path, stopping where a step settles (so its stresses can be read there): 0 once
/// the path has ended, 2 where a step has just settled and it goes on, 1 otherwise.
#[no_mangle]
pub extern "C" fn shell_large_step(handle: u32, n: u32) -> u32 {
    with_shell(handle, |m| {
        let was = m.path.as_ref().map_or(0, |r| r.steps);
        for _ in 0..n.max(1) {
            if !m.large_step() {
                return 0;
            }
            if m.path.as_ref().is_some_and(|r| r.steps > was) {
                return 2;
            }
        }
        1
    })
    .unwrap_or(0)
}

/// The path so far, as tet_large_state lays it out (the stresses 0: the study reads them, shell_large_strains); its
/// last settled movements into `u` (6 a node) unless u is null. Returns how many points (0: no path).
///
/// # Safety
/// out has room for `room` numbers, u (when not null) for 6 × nodes.
#[no_mangle]
pub unsafe extern "C" fn shell_large_state(handle: u32, out: *mut f64, room: u32, u: *mut f64) -> u32 {
    use kerf_fe::path::PathEnd;
    with_shell(handle, |m| {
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

/// Each triangle's strains bent far at the movements u (ShellModel::large_strains; 24 numbers a triangle, as
/// shell_strains gives them). Returns 1.
///
/// # Safety
/// `u` is 6 × nodes numbers; `out` has room for 24 × triangles.
#[no_mangle]
pub unsafe extern "C" fn shell_large_strains(handle: u32, u: *const f64, out: *mut f64) -> u32 {
    with_shell(handle, |m| {
        let s = m.large_strains(std::slice::from_raw_parts(u, 6 * m.nodes));
        std::slice::from_raw_parts_mut(out, s.len()).copy_from_slice(&s);
        1
    })
    .unwrap_or(0)
}

/// Ends the path (its memory back; the walls stay drawn as shell_imperfect last drew them).
#[no_mangle]
pub extern "C" fn shell_large_drop(handle: u32) {
    with_shell(handle, |m| m.large_drop());
}

#[no_mangle]
pub extern "C" fn shell_drop(handle: u32) {
    SHELLS.with(|all| {
        if let Some(slot) = all.borrow_mut().get_mut(handle as usize) {
            *slot = None;
        }
    });
}

// ---------- remeshing a wall's surface ----------

thread_local! {
    static MESHES: RefCell<Vec<Option<Surface>>> = const { RefCell::new(Vec::new()) };
}

/// Lays an even triangle mesh over a wall's surface, its edges near the size wanted there (shellMesh.ts sizeField
/// and remesh, giving the same mesh to the bit). `head` holds 6 numbers: corners, triangles, h, the smallest size,
/// how fast the size may grow per mm, and how many rounds to take. `pos` is 3 numbers a corner, `tris` 3 a triangle
/// (counter-clockwise seen from outside), `patch` 1 a triangle (its smooth patch). Returns a handle to the mesh made,
/// whose size `remesh_info` gives and `remesh_get` reads.
///
/// # Safety
/// Each pointer is to as many numbers as `head` says.
#[no_mangle]
pub unsafe extern "C" fn remesh_new(head: *const f64, pos: *const f64, tris: *const u32, patch: *const i32) -> i32 {
    let h = std::slice::from_raw_parts(head, 6);
    let (nv, nt) = (h[0] as usize, h[1] as usize);
    let src = Surface { p: std::slice::from_raw_parts(pos, 3 * nv).to_vec(), t: std::slice::from_raw_parts(tris, 3 * nt).to_vec(), patch: std::slice::from_raw_parts(patch, nt).to_vec() };
    if src.t.iter().any(|&v| v as usize >= nv) {
        return -1;
    }
    let field = size_field(&src.p, &src.t, &src.patch, h[2], h[3], h[4]);
    let m = remesh(&src, &field, h[5] as usize);
    MESHES.with(|all| {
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

/// Writes 2 numbers: the mesh's corners and triangles. Returns 1.
///
/// # Safety
/// `out` has room for 2 numbers.
#[no_mangle]
pub unsafe extern "C" fn remesh_info(handle: u32, out: *mut f64) -> u32 {
    MESHES.with(|all| match all.borrow().get(handle as usize) {
        Some(Some(m)) => {
            let o = std::slice::from_raw_parts_mut(out, 2);
            o[0] = (m.p.len() / 3) as f64;
            o[1] = (m.t.len() / 3) as f64;
            1
        }
        _ => 0,
    })
}

/// Copies the mesh out (as `remesh_new` takes it) and lets it go. Returns 1.
///
/// # Safety
/// The pointers have room for what `remesh_info` says.
#[no_mangle]
pub unsafe extern "C" fn remesh_take(handle: u32, pos: *mut f64, tris: *mut u32, patch: *mut i32) -> u32 {
    MESHES.with(|all| match all.borrow_mut().get_mut(handle as usize).and_then(|slot| slot.take()) {
        Some(m) => {
            std::slice::from_raw_parts_mut(pos, m.p.len()).copy_from_slice(&m.p);
            std::slice::from_raw_parts_mut(tris, m.t.len()).copy_from_slice(&m.t);
            std::slice::from_raw_parts_mut(patch, m.patch.len()).copy_from_slice(&m.patch);
            1
        }
        None => 0,
    })
}
