//! A part meshed in quadratic tetrahedra for a strength study, as the app hands it in and reads it back: its surface
//! triangles in (welded, turned outward, and grouped into the solid's faces, given or found by the angle between
//! neighbours), the mesh out (nodes, boundary faces and the face of the part each lies on), and the solve run a few
//! iterations at a time so the page can report progress and stop it; then the stresses at the nodes, and the movement
//! and stress at any points (the part's own surface vertices, probes).

use super::after::{self, NodeFields};
use super::eigen::{mass_solve, Lobpcg};
use super::error;
use super::smooth;
use super::fx::FxMap;
use super::large::{LargeRun, LargeState};
use crate::path::PathModel;

use super::features::{snap, SnapReport};
use super::current::Currents;
use super::heat::{Heat, HeatSolve, Warm};
use super::solve::{Multigrid, Pcg};
use super::stuff::{dihedrals, stuff, stuff_in, NONE};
use super::surface::Surface;
use super::tet10::{shapes, Tet10};
use super::par;
use crate::pool::Out;
use std::sync::Arc;

/// How far (degrees) a part on a large-deflection path turns before its preconditioner is drawn again as it is bent.
const REDRAW_TURN: f64 = 10.0;

pub struct Model {
    pub t: Tet10,
    /// per boundary face (as t.faces): the part's face it lies on, and the input triangle nearest its middle
    pub face: Vec<u32>,
    pub src: Vec<u32>,
    pub report: SnapReport,
    /// the lattice's spacing, mm
    pub h: f64,
    /// the smallest dihedral angle of any element, degrees
    pub smallest: f64,
    /// the surface's edges not shared by exactly two triangles (0 for a closed surface)
    pub open_edges: usize,
    /// the surface's volume (its smooth faces': the triangles' and how far the faces bulge off them, smooth::bulge)
    /// and the mesh's, mm³
    pub surface_volume: f64,
    pub volume: f64,
    pub held: Vec<bool>,
    mg: Option<Multigrid>,
    run: Option<Pcg>,
    /// the large-deflection state the tangent is taken at (large_at), and whether the solve running is on it
    large: Option<LargeState>,
    run_large: bool,
    /// a large-deflection path's preconditioner drawn on the part as bent (Tet10::moved_by), and the movements it was
    /// drawn at
    bent: Option<(Tet10, Multigrid, Vec<f64>)>,
    /// a large-deflection path under way (large_begin)
    pub path: Option<LargeRun>,
    /// the corners where the part is drawn, kept while it is drawn imperfect (imperfect)
    drawn: Option<Vec<[f64; 3]>>,
    /// a search for natural frequencies or buckling loads (modes_start, buckle_start)
    eig: Option<EigRun>,
    /// heat through the part (heat.rs): the problem set (heat_set), and a warm-up under way (warm_begin); currents
    /// through it (current.rs: current_sigma, current_add)
    pub heat: Option<Heat>,
    pub warm: Option<Warm>,
    pub currents: Option<Currents>,
    find: Option<Locator>,
    /// the nodal stresses of the last after() (stress_rows reads them)
    last: Vec<[f64; 6]>,
    /// the part's surface, its triangles' faces and their numbers in the input, and the smooth surface's normals at
    /// the triangles' corners, kept for submodels (sub)
    surf: Arc<Surface>,
    sface: Arc<Vec<u32>>,
    orig: Arc<Vec<u32>>,
    normals: Arc<Vec<[[f64; 3]; 3]>>,
}

/// Why a part could not be meshed.
#[derive(Debug)]
pub enum MeshError {
    NoTriangles,
    /// the stuffing found no inside (the lattice too coarse for the part, or the surface inside out and open)
    Empty,
}

/// Merges points that agree to a millionth of the part's size, drops triangles left with a repeated corner, and
/// returns the points, the triangles and each kept triangle's index in the input.
pub fn weld(points: &[[f64; 3]], tris: &[[u32; 3]]) -> (Vec<[f64; 3]>, Vec<[u32; 3]>, Vec<u32>) {
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for p in points {
        for a in 0..3 {
            lo[a] = lo[a].min(p[a]);
            hi[a] = hi[a].max(p[a]);
        }
    }
    let size = (0..3).map(|a| hi[a] - lo[a]).fold(0.0, f64::max).max(1e-9);
    let q = 1e-6 * size;
    let mut map: FxMap<[i64; 3], u32> = FxMap::default();
    let mut out = Vec::new();
    let idx: Vec<u32> = points
        .iter()
        .map(|p| {
            let k = [((p[0] - lo[0]) / q).round() as i64, ((p[1] - lo[1]) / q).round() as i64, ((p[2] - lo[2]) / q).round() as i64];
            *map.entry(k).or_insert_with(|| {
                out.push(*p);
                out.len() as u32 - 1
            })
        })
        .collect();
    let mut t = Vec::with_capacity(tris.len());
    let mut orig = Vec::with_capacity(tris.len());
    for (k, f) in tris.iter().enumerate() {
        let g = f.map(|i| idx[i as usize]);
        if g[0] != g[1] && g[1] != g[2] && g[0] != g[2] {
            t.push(g);
            orig.push(k as u32);
        }
    }
    (out, t, orig)
}

/// Groups triangles into faces: neighbours (sharing an edge) whose normals differ by less than `angle` degrees are on
/// the same face. Returns each triangle's face.
pub fn faces_by_angle(s: &Surface, angle: f64) -> Vec<u32> {
    let n = s.t.len();
    let normal: Vec<[f64; 3]> = s
        .t
        .iter()
        .map(|t| {
            let (a, b, c) = (s.p[t[0] as usize], s.p[t[1] as usize], s.p[t[2] as usize]);
            let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
            let v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
            let m = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
            let l = (m[0] * m[0] + m[1] * m[1] + m[2] * m[2]).sqrt().max(1e-300);
            [m[0] / l, m[1] / l, m[2] / l]
        })
        .collect();
    let mut by_edge: FxMap<(u32, u32), Vec<u32>> = FxMap::default();
    for (k, t) in s.t.iter().enumerate() {
        for (a, b) in [(t[0], t[1]), (t[1], t[2]), (t[2], t[0])] {
            by_edge.entry((a.min(b), a.max(b))).or_default().push(k as u32);
        }
    }
    let cos = angle.to_radians().cos();
    let mut face = vec![NONE; n];
    let mut count = 0u32;
    let mut stack = Vec::new();
    for start in 0..n {
        if face[start] != NONE {
            continue;
        }
        face[start] = count;
        stack.push(start as u32);
        while let Some(k) = stack.pop() {
            let t = s.t[k as usize];
            for (a, b) in [(t[0], t[1]), (t[1], t[2]), (t[2], t[0])] {
                let nb = &by_edge[&(a.min(b), a.max(b))];
                // only across an edge of two triangles: a seam where more meet is an edge of the part
                if nb.len() != 2 {
                    continue;
                }
                for &j in nb {
                    let (nk, nj) = (normal[k as usize], normal[j as usize]);
                    if face[j as usize] == NONE && nk[0] * nj[0] + nk[1] * nj[1] + nk[2] * nj[2] >= cos {
                        face[j as usize] = count;
                        stack.push(j);
                    }
                }
            }
        }
        count += 1;
    }
    face
}

/// What an eigen search (Lobpcg) is of: the natural frequencies (K·φ = ω²·M·φ, M of the elements' densities, t/mm³;
/// with the stresses of a solve, under its loads: K + K_G), or the buckling loads of a solve's loads (K_G·φ = θ·K·φ,
/// a load factor −1/θ where θ < 0).
enum Eig {
    Modes { rho: Vec<f64>, under: Option<Geo> },
    Buckle { g: Geo },
}

/// Meshes of up to this many elements (all an assembly's parts together) keep their geometric stiffness element by
/// element (180 bytes each).
pub(crate) const GEO_KEEP: usize = 600_000;

/// A solve's loads' geometric stiffness: kept element by element (Tet10::geometric_blocks), or where the mesh is too
/// big for that, its elements' corner stresses, from which it is worked out each time.
pub(crate) enum Geo {
    Blocks(Vec<[f32; 45]>),
    Stresses(Vec<[[f64; 6]; 4]>),
}

impl Geo {
    fn of(t: &Tet10, sig: Vec<[[f64; 6]; 4]>) -> Geo {
        Geo::with(t, sig, t.el.len() <= GEO_KEEP)
    }

    /// Kept element by element where `keep`, else from the corner stresses each time.
    pub(crate) fn with(t: &Tet10, sig: Vec<[[f64; 6]; 4]>, keep: bool) -> Geo {
        if keep {
            Geo::Blocks(t.geometric_blocks(&sig))
        } else {
            Geo::Stresses(sig)
        }
    }

    pub(crate) fn apply(&self, t: &Tet10, x: &[f64], y: &mut [f64]) {
        match self {
            Geo::Blocks(g) => t.geometric_apply_blocks(g, x, y),
            Geo::Stresses(s) => t.geometric_apply(s, x, y),
        }
    }
}

struct EigRun {
    what: Eig,
    l: Lobpcg,
}

/// The fewest steps a buckling search takes before it may end finding no load factor up to the largest asked about.
pub const BUCKLE_STEPS: usize = 12;

/// The block an eigen search takes for k pairs: a few more, which speed the last of those (as the voxels' modes do).
pub fn eig_block(k: usize) -> usize {
    k + 4.min(2.max(k.div_ceil(2)))
}

impl Model {
    /// Meshes a part: its points (xyz), triangles, each triangle's face (or none: found by `angle`), the smooth
    /// surface's normal at each point (or none: from the triangles, smooth.rs), the lattice's spacing h, and the
    /// material's modulus (MPa) and Poisson's ratio.
    #[allow(clippy::too_many_arguments)]
    pub fn new(points: &[[f64; 3]], tris: &[[u32; 3]], faces: Option<&[u32]>, normals: Option<&[[f64; 3]]>, angle: f64, h: f64, e: f64, nu: f64) -> Result<Model, MeshError> {
        let (p, t, orig) = weld(points, tris);
        if t.is_empty() {
            return Err(MeshError::NoTriangles);
        }
        let mut s = Surface::new(p, t);
        // (turned inside out: each triangle's corners the other way round)
        let mut turn = [0, 1, 2];
        if s.volume() < 0.0 {
            let t: Vec<[u32; 3]> = s.t.iter().map(|q| [q[0], q[2], q[1]]).collect();
            s = Surface::new(s.p.clone(), t);
            turn = [0, 2, 1];
        }
        let mut uses: FxMap<(u32, u32), u32> = FxMap::default();
        for t in &s.t {
            for (a, b) in [(t[0], t[1]), (t[1], t[2]), (t[2], t[0])] {
                *uses.entry((a.min(b), a.max(b))).or_insert(0) += 1;
            }
        }
        let open_edges = uses.values().filter(|&&c| c != 2).count();
        let sface: Vec<u32> = match faces {
            Some(f) => orig.iter().map(|&k| f[k as usize]).collect(),
            None => faces_by_angle(&s, angle),
        };
        let given: Option<Vec<[[f64; 3]; 3]>> = normals.map(|nr| orig.iter().map(|&k| turn.map(|c| nr[tris[k as usize][c] as usize])).collect());
        let cn = smooth::corner_normals(&s, &sface, given.as_deref());
        Model::build(Arc::new(s), Arc::new(sface), Arc::new(orig), Arc::new(cn), open_edges, h, e, nu, None)
    }

    /// The region of this part within the box lo..hi meshed alone with spacing h (a submodel), for a finer look at a
    /// peak: where the box cuts the part, the mesh's boundary faces have no face of the part and no input triangle
    /// (NONE), for the caller to hold at the movements of a coarser solve.
    pub fn sub(&self, lo: [f64; 3], hi: [f64; 3], h: f64, e: f64, nu: f64) -> Result<Model, MeshError> {
        Model::build(self.surf.clone(), self.sface.clone(), self.orig.clone(), self.normals.clone(), self.open_edges, h, e, nu, Some((lo, hi)))
    }

    #[allow(clippy::too_many_arguments)]
    fn build(s: Arc<Surface>, sface: Arc<Vec<u32>>, orig: Arc<Vec<u32>>, normals: Arc<Vec<[[f64; 3]; 3]>>, open_edges: usize, h: f64, e: f64, nu: f64, region: Option<([f64; 3], [f64; 3])>) -> Result<Model, MeshError> {
        let mut m = match region {
            Some((lo, hi)) => stuff_in(&s, h, lo, hi),
            None => stuff(&s, h),
        };
        if m.tets.is_empty() {
            return Err(MeshError::Empty);
        }
        let (fset, report) = snap(&mut m, &s, &sface, 5.0);
        smooth::round_off(&mut m, &s, &sface, &fset, &normals, 5.0);
        // the boundary out to the volume the part has (smooth::secant), but in a finer look round a peak (a box that cuts
        // the part), whose nodes stay on the part's surface where the peak is read (and a contact's gap)
        let moved = if region.is_none_or(|(lo, hi)| s.p.iter().all(|p| (0..3).all(|d| p[d] >= lo[d] && p[d] <= hi[d]))) {
            smooth::secant(&mut m, &s, &sface, &fset, &normals, 5.0)
        } else {
            Vec::new()
        };
        let n = m.tets.len();
        // the smallest angle between faces of any element (a least is the same in any order, so on the threads)
        let smallest = {
            let p = if n >= 2 * par::BLOCK { par::pieces() } else { 1 };
            let mut least = vec![180.0f64; p];
            let lo = Out(least.as_mut_ptr());
            par::each_piece(p, &|t| {
                let mut l = 180.0f64;
                par::blocks(n * t / p, n * (t + 1) / p, 4096, &mut |a, b| {
                    for q in &m.tets[a..b] {
                        l = l.min(dihedrals(q.map(|i| m.nodes[i as usize])).0);
                    }
                });
                // SAFETY: piece t writes only its own entry
                unsafe { *lo.at().add(t) = l };
            });
            least.into_iter().fold(180.0, f64::min)
        };
        let mut t = Tet10::new(&m, vec![e; n], vec![nu; n]);
        t.moved = moved;
        // in a submodel, the faces where the box cuts the part: a little way out of such a face is still in the part
        let cut: Vec<bool> = match region {
            None => vec![false; t.faces.len()],
            Some(_) => t
                .faces
                .iter()
                .map(|f| {
                    let (a, b, c) = (t.x[f[0] as usize], t.x[f[1] as usize], t.x[f[2] as usize]);
                    let nrm = cross3([b[0] - a[0], b[1] - a[1], b[2] - a[2]], [c[0] - a[0], c[1] - a[1], c[2] - a[2]]);
                    let l = (nrm[0] * nrm[0] + nrm[1] * nrm[1] + nrm[2] * nrm[2]).sqrt();
                    l > 0.0 && s.inside([0, 1, 2].map(|d| (a[d] + b[d] + c[d]) / 3.0 + 0.25 * h * nrm[d] / l))
                })
                .collect(),
        };
        // a boundary face's face: the one face all its corners are on, else what most of them lie on
        let face: Vec<u32> = t
            .faces
            .iter()
            .zip(&cut)
            .map(|(f, &cut)| {
                if cut {
                    return NONE;
                }
                let common: Vec<u32> = fset[f[0] as usize].iter().filter(|&&x| x != NONE && fset[f[1] as usize].contains(&x) && fset[f[2] as usize].contains(&x)).cloned().collect();
                if common.len() == 1 {
                    return common[0];
                }
                let ids: Vec<u32> = f[..3].iter().map(|&v| t.tri[v as usize]).filter(|&x| x != NONE).map(|x| sface[x as usize]).collect();
                let mut best = (0, NONE);
                for &x in &ids {
                    let c = ids.iter().filter(|&&y| y == x).count();
                    if c > best.0 {
                        best = (c, x);
                    }
                }
                best.1
            })
            .collect();
        // the input triangle under each boundary face's middle (on its own face where it has one)
        let src: Vec<u32> = t
            .faces
            .iter()
            .zip(&face)
            .zip(&cut)
            .map(|((f, &fc), &cut)| {
                if cut {
                    return NONE;
                }
                let c = [0, 1, 2].map(|a| (t.x[f[0] as usize][a] + t.x[f[1] as usize][a] + t.x[f[2] as usize][a]) / 3.0);
                let hit = if fc != NONE { s.closest(c, &|k| sface[k as usize] == fc) } else { None };
                hit.or_else(|| s.closest(c, &|_| true)).map_or(NONE, |h| orig[h.0 as usize])
            })
            .collect();
        let volume = t.vol.iter().sum();
        let nn = t.nodes();
        let surface_volume = s.volume() + smooth::bulge(&s, &normals);
        Ok(Model { t, face, src, report, h, smallest, open_edges, surface_volume, volume, held: vec![false; 3 * nn], mg: None, run: None, large: None, run_large: false, bent: None, path: None, drawn: None, eig: None, heat: None, warm: None, currents: None, find: None, last: Vec::new(), surf: s, sface, orig, normals })
    }

    /// Holds the unknowns marked (3 a node) and readies the preconditioner for them: Chebyshev smoothing of degree two
    /// on the quadratic unknowns (twenty iterations where one took thirty-three, for five products a step to three).
    pub fn hold(&mut self, held: Vec<bool>) {
        assert_eq!(held.len(), 3 * self.t.nodes());
        self.mg = Some(Multigrid::new(&self.t, &held, 2));
        self.held = held;
        self.run = None;
    }

    /// Starts the solve of K·u = b (x0: the held unknowns' values and a first guess at the rest).
    pub fn start(&mut self, b: &[f64], x0: &[f64], tol: f64, max: usize) {
        let (t, held) = (&self.t, &self.held);
        let mg = self.mg.as_mut().expect("hold() before start()");
        let mut apply = |u: &[f64], y: &mut [f64]| t.apply(u, y);
        let mut pre = |r: &[f64], z: &mut [f64]| mg.apply(t, held, r, z);
        self.run = Some(Pcg::start(&mut apply, &mut pre, held, b, x0, tol, max));
        self.run_large = false;
    }

    /// Up to n iterations; false once the solve is done (on the tangent where large_start started it).
    pub fn step(&mut self, n: usize) -> bool {
        let (t, held) = (&self.t, &self.held);
        let (Some(mg), Some(run)) = (self.mg.as_mut(), self.run.as_mut()) else { return false };
        let large = if self.run_large { self.large.as_ref() } else { None };
        let mut apply = |u: &[f64], y: &mut [f64]| match large {
            Some(st) => t.large_apply(st, u, y),
            None => t.apply(u, y),
        };
        let mut pre = |r: &[f64], z: &mut [f64]| mg.apply(t, held, r, z);
        for _ in 0..n {
            if !run.step(&mut apply, &mut pre, held) {
                return false;
            }
        }
        !run.done()
    }

    /// Large deflection (large.rs): the internal forces at the movements u (3 a node, the held ones' set values among
    /// them), and the state the tangent of the next large_start is taken at.
    pub fn large_at(&mut self, u: &[f64]) -> Vec<f64> {
        let mut f = vec![0.0; u.len()];
        self.large = Some(self.t.large_state(u, &mut f));
        f
    }

    /// Starts the solve of K_T·x = b on the tangent at large_at's movements (x0: the held unknowns' values and a first
    /// guess at the rest), preconditioned by the small-movement stiffness's multigrid; step and state as start's. A
    /// tangent no longer positive (past a load the part can carry) ends it early, its residual left as it got.
    pub fn large_start(&mut self, b: &[f64], x0: &[f64], tol: f64, max: usize) {
        let (t, held) = (&self.t, &self.held);
        let st = self.large.as_ref().expect("large_at() before large_start()");
        let mg = self.mg.as_mut().expect("hold() before large_start()");
        let mut apply = |u: &[f64], y: &mut [f64]| t.large_apply(st, u, y);
        let mut pre = |r: &[f64], z: &mut [f64]| mg.apply(t, held, r, z);
        self.run = Some(Pcg::start(&mut apply, &mut pre, held, b, x0, tol, max));
        self.run_large = true;
    }

    /// Whether the running solve broke off (its tangent or preconditioner stopped being positive).
    pub fn broke(&self) -> bool {
        self.run.as_ref().is_some_and(|r| r.broke)
    }

    /// Ends the large-deflection solve or path: its state's memory back.
    pub fn large_drop(&mut self) {
        self.large = None;
        self.path = None;
        self.bent = None;
        if self.run_large {
            self.run = None;
            self.run_large = false;
        }
    }

    /// Solves K_T·x = b on the tangent large_at left, from x0, to tol of b (at most max iterations): x, the
    /// iterations, and whether it broke off (the tangent no longer positive) or stopped short. Preconditioned by the
    /// multigrid drawn on the part as bent where the path drew one (large_settled), else by hold()'s.
    fn large_solve(&mut self, b: &[f64], x0: &[f64], tol: f64, max: usize) -> (Vec<f64>, usize, bool) {
        let (t, held) = (&self.t, &self.held);
        let st = self.large.as_ref().expect("large_at() before a tangent solve");
        let mut apply = |u: &[f64], y: &mut [f64]| t.large_apply(st, u, y);
        let mut pre: Box<dyn FnMut(&[f64], &mut [f64])> = match self.bent.as_mut() {
            Some((tb, mgb, _)) => Box::new(move |r: &[f64], z: &mut [f64]| mgb.apply(tb, held, r, z)),
            None => {
                let mg = self.mg.as_mut().expect("hold() before a tangent solve");
                Box::new(move |r: &[f64], z: &mut [f64]| mg.apply(t, held, r, z))
            }
        };
        let mut run = Pcg::start(&mut apply, &mut *pre, held, b, x0, tol, max);
        while run.step(&mut apply, &mut *pre, held) {}
        let broke = run.broke || run.res > tol.max(1e-3);
        (run.x, run.it, broke)
    }

    /// Begins a large-deflection path (crate::path) under the loads b (3 a node; held entries ignored), from the
    /// part as drawn now (imperfect, for a buckling path) with nothing moved: a first step by the load to the factor
    /// `first`, then steps in how far node `ctrl` moves along `dir` (a unit), each found with its load factor, doubling
    /// while they settle quickly; to the factor `upto`, or until that node has moved `far` (mm), or past a collapse.
    /// Steps settle to a residual of tol of the loads.
    #[allow(clippy::too_many_arguments)]
    pub fn large_begin(&mut self, b: &[f64], ctrl: usize, dir: [f64; 3], first: f64, upto: f64, far: f64, tol: f64) {
        assert_eq!(b.len(), 3 * self.t.nodes());
        self.path = Some(LargeRun::new(b, &self.held, ctrl, 3, dir, first, upto, far, tol));
        self.bent = None;
    }

    /// One Newton iteration of the path's step under way (a step settled starts the next); false once it has ended.
    pub fn large_step(&mut self) -> bool {
        let Some(mut r) = self.path.take() else { return false };
        let going = r.step(self);
        self.path = Some(r);
        going
    }

    /// Draws the part imperfect: its corners moved off where they are drawn by amp times shape (3 a node, over every
    /// node), its middles to their edges' middles (Tet10::redraw); amp 0 draws it as it was, to the last bit. Its
    /// preconditioner stays the one hold() made, for a part drawn a small share of its size off.
    pub fn imperfect(&mut self, shape: &[f64], amp: f64) {
        assert_eq!(shape.len(), 3 * self.t.nodes());
        self.bent = None;
        let x0 = self.drawn.get_or_insert_with(|| self.t.x[..self.t.corners].to_vec());
        self.t.redraw(x0, shape, amp);
        if amp == 0.0 {
            self.drawn = None;
        }
        self.find = None;
    }

    /// The solve so far: its iterations, residual, whether it reached the tolerance, and its movements.
    pub fn state(&self) -> Option<(usize, f64, bool, &[f64])> {
        self.run.as_ref().map(|r| (r.it, r.res, r.res <= r.tol, r.x.as_slice()))
    }

    /// The preconditioner's levels (unknowns on each).
    pub fn levels(&self) -> Vec<usize> {
        self.mg.as_ref().map_or(Vec::new(), |m| {
            let mut l = vec![3 * self.t.nodes()];
            l.extend(m.amg.sizes());
            l
        })
    }

    /// Starts the search for the k lowest natural frequencies of the part held as hold() holds it (its held unknowns
    /// do not move), its elements' densities rho (t/mm³); with `under` (corner_stresses of a solve), under that
    /// solve's loads. From the shapes given, the rest random; to a residual of tol, in at most max steps.
    pub fn modes_start(&mut self, rho: Vec<f64>, under: Option<Vec<[[f64; 6]; 4]>>, k: usize, start: &[Vec<f64>], tol: f64, max: usize) {
        assert_eq!(rho.len(), self.t.el.len());
        let what = Eig::Modes { rho, under: under.map(|s| Geo::of(&self.t, s)) };
        self.eig_begin(what, k, start, tol, max);
    }

    /// Starts the search for the k lowest buckling load factors of the loads whose solve left the movements u (held
    /// as hold() holds it): K_G of its stresses, K_G·φ = θ·K·φ for the smallest θ, each a load factor −1/θ where θ < 0
    /// (the loads as given; θ > 0 are the loads reversed, which this never looks for), up to the factor `most`: past
    /// it θ crowds towards nothing, and a search that finds none below −1/most in BUCKLE_STEPS steps ends there. With
    /// `reversed`, of the loads reversed (K_G's sign turned).
    #[allow(clippy::too_many_arguments)]
    pub fn buckle_start(&mut self, u: &[f64], reversed: bool, k: usize, start: &[Vec<f64>], tol: f64, max: usize, most: f64) {
        let mut sig = self.t.corner_stresses(u);
        if reversed {
            sig.iter_mut().for_each(|e| e.iter_mut().for_each(|c| c.iter_mut().for_each(|v| *v = -*v)));
        }
        self.eig_begin(Eig::Buckle { g: Geo::of(&self.t, sig) }, k, start, tol, max);
        let l = &mut self.eig.as_mut().unwrap().l;
        l.below = Some(-1.0 / most);
        l.min_steps = BUCKLE_STEPS;
    }

    fn eig_begin(&mut self, what: Eig, k: usize, start: &[Vec<f64>], tol: f64, max: usize) {
        let (t, held) = (&self.t, &self.held);
        let mg = self.mg.as_mut().expect("hold() before an eigen search");
        let n = 3 * t.nodes();
        let mut p = |r: &[f64], z: &mut [f64]| mg.apply(t, held, r, z);
        let l = {
            let (mut a, mut b) = eig_ops(t, &what);
            Lobpcg::start(n, k, eig_block(k), start, &mut a, &mut b, &mut p, held, tol, max, matches!(what, Eig::Buckle { .. }))
        };
        self.eig = Some(EigRun { what, l });
    }

    /// Up to n steps of the eigen search; false once it is over.
    pub fn eig_step(&mut self, n: usize) -> bool {
        let (t, held) = (&self.t, &self.held);
        let (Some(mg), Some(run)) = (self.mg.as_mut(), self.eig.as_mut()) else { return false };
        let EigRun { what, l } = run;
        let mut p = |r: &[f64], z: &mut [f64]| mg.apply(t, held, r, z);
        let (mut a, mut b) = eig_ops(t, what);
        for _ in 0..n {
            if !l.step(&mut a, &mut b, &mut p, held) {
                return false;
            }
        }
        !(l.converged() || l.broke || l.it >= l.max)
    }

    /// The eigen search so far: its steps, the largest residual of the pairs wanted, whether they are all within its
    /// tolerance, and their values θ (ω² in 1/s² for the frequencies, with K in N/mm and M in t; −1/λ for buckling).
    pub fn eig_state(&self) -> Option<(usize, f64, bool, Vec<f64>)> {
        self.eig.as_ref().map(|r| {
            let l = &r.l;
            let worst = l.res[..l.k].iter().cloned().fold(0.0, f64::max);
            (l.it, worst, l.converged() && !l.broke, l.theta[..l.k].to_vec())
        })
    }

    /// The eigen search's j-th vector (B-normal: φᵀ·M·φ = 1 for the frequencies, φᵀ·K·φ = 1 for buckling).
    pub fn eig_vector(&self, j: usize) -> Option<Vec<f64>> {
        self.eig.as_ref().filter(|r| j < r.l.k).map(|r| r.l.vector(j))
    }

    /// Ends the eigen search (its vectors' memory back).
    pub fn eig_drop(&mut self) {
        self.eig = None;
    }

    /// The eigen search's shapes of the pairs wanted at the points pts (3 numbers each): disp_many of them.
    pub fn eig_at(&mut self, pts: &[f64]) -> Option<Vec<f64>> {
        let run = self.eig.take()?;
        let us: Vec<&[f64]> = (0..run.l.k).map(|j| run.l.column(j)).collect();
        let out = self.disp_many(pts, &us);
        drop(us);
        self.eig = Some(run);
        Some(out)
    }

    /// y = M·x for elements of densities rho (t/mm³).
    pub fn mass_apply(&self, rho: &[f64], x: &[f64], y: &mut [f64]) {
        self.t.mass_apply(rho, x, y);
    }

    /// What shaking the supports along x, y and z puts on the part held as hold() holds it, and the mass that moves
    /// with them: M·r for r the unit movement along each (3 vectors of 3 a node, one after another: a mode's
    /// participation φᵀ·M·r), and the moving mass along each, t, bᵀ·M_ff⁻¹·b of b = M·r over the free unknowns,
    /// which is what every mode's effective mass along it adds up to (all of the mass, less what the supports hold).
    pub fn mass_along(&self, rho: &[f64]) -> (Vec<f64>, [f64; 3]) {
        let n = 3 * self.t.nodes();
        let dg = self.t.mass_diagonal(rho);
        let mut mr = vec![0.0; 3 * n];
        let mut along = [0.0; 3];
        for d in 0..3 {
            let r: Vec<f64> = (0..n).map(|i| if i % 3 == d { 1.0 } else { 0.0 }).collect();
            let b = &mut mr[d * n..(d + 1) * n];
            self.t.mass_apply(rho, &r, b);
            let mut m = |x: &[f64], y: &mut [f64]| self.t.mass_apply(rho, x, y);
            along[d] = mass_solve(&mut m, &dg, &self.held, b, 1e-6, 500).1;
        }
        (mr, along)
    }

    /// The element a point is in, or the one it is least outside of nearby, and the point's barycentric coordinates in
    /// it (None far from the mesh).
    pub fn locate(&mut self, p: [f64; 3]) -> Option<(usize, [f64; 4])> {
        if self.find.is_none() {
            self.find = Some(Locator::new(&self.t, self.h));
        }
        self.find.as_ref().unwrap().locate(&self.t, p)
    }

    /// The movement (3) and the averaged stress (6) at a point, from the movements u and the nodal stresses ns, through
    /// the quadratic shapes of the element the point is in.
    pub fn sample(&mut self, p: [f64; 3], u: &[f64], ns: &[[f64; 6]]) -> Option<([f64; 3], [f64; 6])> {
        let (k, l) = self.locate(p)?;
        Some(interpolate(&self.t, k, l, u, ns))
    }

    /// What follows a solve with movements u, in one go on the threads: the nodal stresses (kept for stress_rows), the
    /// nodes within r of those in `from` (its cells `cell` across, see after::near), the per-node fields from those
    /// with the allowable stress, Young's modulus, Poisson's ratio and the shear modulus (after::node_fields), and the
    /// movement and stress at points (as sample_all, into out).
    #[allow(clippy::too_many_arguments)]
    pub fn after(&mut self, u: &[f64], from: &[u32], r: f64, cell: f64, allowable: f64, e: f64, nu: f64, g: f64, pts: &[f64], out: &mut [f64]) -> (NodeFields, Vec<u8>) {
        let s = self.t.nodal_stress(u);
        self.after_with(u, s, from, r, cell, allowable, e, nu, g, pts, out)
    }

    /// after() with the nodal stresses s given (a field that is not u's own: shaking's, each node's own peak) rather
    /// than worked out from u.
    #[allow(clippy::too_many_arguments)]
    pub fn after_with(&mut self, u: &[f64], s: Vec<[f64; 6]>, from: &[u32], r: f64, cell: f64, allowable: f64, e: f64, nu: f64, g: f64, pts: &[f64], out: &mut [f64]) -> (NodeFields, Vec<u8>) {
        let near = after::near(&self.t.x, from, r, cell);
        let f = after::node_fields(&s, u, &near, allowable, e, nu, g);
        self.sample_all(pts, u, &s, out);
        self.last = s;
        (f, near)
    }

    /// The nodal stresses (6 each) of the last after() at the nodes given, into out; false before one (or for a node
    /// past the last).
    pub fn stress_rows(&self, nodes: &[u32], out: &mut [f64]) -> bool {
        if nodes.iter().any(|&n| n as usize >= self.last.len()) {
            return false;
        }
        for (i, &n) in nodes.iter().enumerate() {
            out[6 * i..6 * i + 6].copy_from_slice(&self.last[n as usize]);
        }
        true
    }

    /// The whole mesh's error and energy (error::energy_error) under the movements u with the last after()'s nodal
    /// stresses; None before one.
    pub fn energy_error(&self, u: &[f64]) -> Option<(f64, f64)> {
        if self.last.len() != self.t.nodes() {
            return None;
        }
        Some(error::energy_error(&self.t, u, &self.last))
    }

    /// The movement at each point (3 numbers each) from the movements u, through the quadratic shapes of the element
    /// the point is in (or is least outside of nearby); NaN for a point far from the mesh.
    pub fn disp_at(&mut self, pts: &[f64], u: &[f64]) -> Vec<f64> {
        let mut out = vec![f64::NAN; pts.len()];
        for (i, p) in pts.chunks_exact(3).enumerate() {
            if let Some((k, l)) = self.locate([p[0], p[1], p[2]]) {
                let (n, q) = (shapes(l), &self.t.el[k]);
                for d in 0..3 {
                    out[3 * i + d] = (0..10).map(|j| n[j] * u[3 * q[j] as usize + d]).sum();
                }
            }
        }
        out
    }

    /// disp_at for several movement fields at once (3 a node each), the points located once, on the threads: a field's
    /// movements at all the points after another's (3 numbers a point; NaN for a point far from the mesh).
    pub fn disp_many(&mut self, pts: &[f64], us: &[&[f64]]) -> Vec<f64> {
        if self.find.is_none() {
            self.find = Some(Locator::new(&self.t, self.h));
        }
        let np = pts.len() / 3;
        let mut out = vec![f64::NAN; 3 * np * us.len()];
        let (t, find) = (&self.t, self.find.as_ref().unwrap());
        let oo = Out(out.as_mut_ptr());
        par::ranges(np, 512, &|a, b| {
            // the element the last point was in: the next is often in it too (see Locator::locate_near)
            let mut last = usize::MAX;
            for i in a..b {
                let Some((k, l)) = find.locate_near(t, [pts[3 * i], pts[3 * i + 1], pts[3 * i + 2]], last) else { continue };
                last = k;
                let (n, q) = (shapes(l), &t.el[k]);
                for (f, u) in us.iter().enumerate() {
                    for d in 0..3 {
                        let v: f64 = (0..10).map(|j| n[j] * u[3 * q[j] as usize + d]).sum();
                        // SAFETY: point i's numbers in each field are its own
                        unsafe { *oo.at().add(3 * (f * np + i) + d) = v };
                    }
                }
            }
        });
        out
    }

    /// A field of one number a node (temperatures) at each point (3 numbers each), through the quadratic shapes of the
    /// element it is in (or is least outside of nearby), on the threads; NaN for a point far from the mesh.
    pub fn scalar_at(&mut self, pts: &[f64], v: &[f64]) -> Vec<f64> {
        self.scalar_at_outside(pts, v, NEAR).0
    }

    /// scalar_at, and per point how far outside the element it was read from it lies, as the most its barycentric
    /// coordinates go below nothing (0 inside; NaN where none was near): near, the rings of the locator's boxes round a
    /// point's own that are searched for an element it is in or least outside of (1 for a grid through the part, which
    /// needs no number more than a box off it and is mostly read outside it between fins and ribs; NEAR, 2, else).
    pub fn scalar_at_outside(&mut self, pts: &[f64], v: &[f64], near: usize) -> (Vec<f64>, Vec<f64>) {
        if self.find.is_none() {
            self.find = Some(Locator::new(&self.t, self.h));
        }
        let np = pts.len() / 3;
        let mut out = vec![f64::NAN; np];
        let mut off = vec![f64::NAN; np];
        let (t, find) = (&self.t, self.find.as_ref().unwrap());
        let (oo, fo) = (Out(out.as_mut_ptr()), Out(off.as_mut_ptr()));
        par::ranges(np, 512, &|a, b| {
            let mut last = usize::MAX;
            for i in a..b {
                let Some((k, l)) = find.locate_near_within(t, [pts[3 * i], pts[3 * i + 1], pts[3 * i + 2]], last, near) else { continue };
                last = k;
                let (n, q) = (shapes(l), &t.el[k]);
                let x: f64 = (0..10).map(|j| n[j] * v[q[j] as usize]).sum();
                let below = l.iter().fold(0.0f64, |m, &c| m.max(-c));
                // SAFETY: point i's own numbers
                unsafe {
                    *oo.at().add(i) = x;
                    *fo.at().add(i) = below;
                }
            }
        });
        (out, off)
    }

    /// A field of one number a node (temperatures) on a grid (its first point origin, its spacing step and its points
    /// n along x, y and z, x fastest), each point read through the quadratic shapes of the element it is in, or of the
    /// one it is least outside of among those whose corners' box it lies within `reach` of each way (clamped into it,
    /// as scalar_at_outside reads a point); and how far outside that element it lies (the most its barycentric
    /// coordinates go below nothing: 0 inside). NaN for both where no element is that near. Each element visits the
    /// grid points round it, where scalar_at_outside has each point search the boxes round it for its element: far
    /// fewer coordinates worked out where much of the grid lies outside the part, between fins and ribs. A point on
    /// elements' common faces takes the first of them (their values agree), and the grid's layers go in bands each
    /// one thread's, so the answers are the same on any number of threads.
    pub fn scalar_grid(&self, v: &[f64], origin: [f64; 3], step: [f64; 3], n: [usize; 3], reach: f64) -> (Vec<f64>, Vec<f64>) {
        let t = &self.t;
        let ne = t.el.len();
        let np = n[0] * n[1] * n[2];
        if np == 0 || ne == 0 {
            return (vec![f64::NAN; np], vec![f64::NAN; np]);
        }
        // each element's grid points each way (none where its box, reach out, takes in none)
        let along = |a: usize, lo: f64, hi: f64| -> Option<[usize; 2]> {
            let st = if step[a] > 0.0 { step[a] } else { f64::INFINITY };
            let i0 = ((lo - reach - origin[a]) / st).ceil().max(0.0);
            let i1 = ((hi + reach - origin[a]) / st).floor().min((n[a] - 1) as f64);
            (i0 <= i1).then_some([i0 as usize, i1 as usize])
        };
        let mut spans = vec![[[0usize; 2]; 3]; ne];
        let mut some = vec![false; ne];
        {
            let (so, mo) = (Out(spans.as_mut_ptr()), Out(some.as_mut_ptr()));
            par::ranges(ne, 4096, &|a, b| {
                for k in a..b {
                    let mut lo = [f64::INFINITY; 3];
                    let mut hi = [f64::NEG_INFINITY; 3];
                    for &c in &t.el[k][..4] {
                        let p = t.x[c as usize];
                        for d in 0..3 {
                            lo[d] = lo[d].min(p[d]);
                            hi[d] = hi[d].max(p[d]);
                        }
                    }
                    let (Some(x), Some(y), Some(z)) = (along(0, lo[0], hi[0]), along(1, lo[1], hi[1]), along(2, lo[2], hi[2])) else { continue };
                    // SAFETY: element k's own
                    unsafe {
                        *so.at().add(k) = [x, y, z];
                        *mo.at().add(k) = true;
                    }
                }
            });
        }
        // the elements by the first layer (z) they reach, in order within each; the most layers one reaches
        let nz = n[2];
        let mut first = vec![0u32; nz + 1];
        let mut deepest = 0;
        for k in 0..ne {
            if some[k] {
                first[spans[k][2][0] + 1] += 1;
                deepest = deepest.max(spans[k][2][1] - spans[k][2][0]);
            }
        }
        for z in 0..nz {
            first[z + 1] += first[z];
        }
        let mut list = vec![0u32; first[nz] as usize];
        let mut fill = first.clone();
        for k in 0..ne {
            if some[k] {
                let z = spans[k][2][0];
                list[fill[z] as usize] = k as u32;
                fill[z] += 1;
            }
        }
        // the layers in bands, each band's points written by the thread doing it alone
        let mut best = vec![f64::INFINITY; np];
        let mut who = vec![u32::MAX; np];
        let bands = (4 * par::pieces()).clamp(1, nz);
        let (bo, wo) = (Out(best.as_mut_ptr()), Out(who.as_mut_ptr()));
        par::in_turn(par::pieces(), bands, &|b| {
            let (z0, z1) = (nz * b / bands, nz * (b + 1) / bands);
            if z0 >= z1 {
                return;
            }
            for &k in &list[first[z0.saturating_sub(deepest)] as usize..first[z1] as usize] {
                let k = k as usize;
                let s = spans[k];
                if s[2][1] < z0 {
                    continue;
                }
                let g = &t.grad[k];
                let x0 = t.x[t.el[k][0] as usize];
                for iz in s[2][0].max(z0)..=s[2][1].min(z1 - 1) {
                    let dz = origin[2] + iz as f64 * step[2] - x0[2];
                    for iy in s[1][0]..=s[1][1] {
                        let dy = origin[1] + iy as f64 * step[1] - x0[1];
                        let (c1, c2, c3) = (g[1][1] * dy + g[1][2] * dz, g[2][1] * dy + g[2][2] * dz, g[3][1] * dy + g[3][2] * dz);
                        let row = n[0] * (iy + n[1] * iz);
                        for ix in s[0][0]..=s[0][1] {
                            let dx = origin[0] + ix as f64 * step[0] - x0[0];
                            let (l1, l2, l3) = (g[1][0] * dx + c1, g[2][0] * dx + c2, g[3][0] * dx + c3);
                            let l0 = 1.0 - l1 - l2 - l3;
                            let out = -(l0.min(l1).min(l2).min(l3).min(0.0));
                            let i = row + ix;
                            // SAFETY: point i is in this band's layers, which no other thread writes
                            unsafe {
                                let (bp, wp) = (bo.at().add(i), wo.at().add(i));
                                if out < *bp || (out == *bp && (k as u32) < *wp) {
                                    *bp = out;
                                    *wp = k as u32;
                                }
                            }
                        }
                    }
                }
            }
        });
        // each point's value through its element, clamped into it
        let mut out = vec![f64::NAN; np];
        let oo = Out(out.as_mut_ptr());
        par::ranges(np, 4096, &|a, b| {
            for i in a..b {
                let k = who[i];
                if k == u32::MAX {
                    continue;
                }
                let (ix, iy, iz) = (i % n[0], (i / n[0]) % n[1], i / (n[0] * n[1]));
                let p = [origin[0] + ix as f64 * step[0], origin[1] + iy as f64 * step[1], origin[2] + iz as f64 * step[2]];
                let l = Locator::settle(Locator::coords(t, k as usize, p));
                let (sh, q) = (shapes(l), &t.el[k as usize]);
                // SAFETY: point i's own
                unsafe { *oo.at().add(i) = (0..10).map(|j| sh[j] * v[q[j] as usize]).sum() };
            }
        });
        let off = best.into_iter().map(|b| if b.is_finite() { b } else { f64::NAN }).collect();
        (out, off)
    }

    /// Sets the heat problem (heat.rs): the part's conductivity (W/(mm·K)), heat capacity (J/(mm³·K)) and heat made
    /// (W/mm³); per boundary face its film (W/(mm²·K)) and the film's air (°C), emissivity and heat let in (W/mm²); the
    /// surroundings' temperature for radiation (°C); per node the temperature it is held at (NaN: free).
    #[allow(clippy::too_many_arguments)]
    pub fn heat_set(&mut self, k: f64, rc: f64, q: f64, h: Vec<f64>, ta: Vec<f64>, eps: Vec<f64>, flux: Vec<f64>, amb: f64, fixed: Vec<f64>) {
        let ne = self.t.el.len();
        self.heat = Some(Heat::new(&self.t, vec![k; ne], vec![rc; ne], vec![q; ne], h, ta, eps, flux, Vec::new(), amb, fixed));
        self.warm = None;
    }

    /// Radiation between the part's faces that see one another (heat_set first), in about `patches` patches from about
    /// `rays` rays: its patches, the rays traced, and the share of the radiating faces' view that falls on other faces;
    /// None where no face sees another (each then radiating to the surroundings alone).
    pub fn heat_radiate(&mut self, patches: usize, rays: usize) -> Option<(usize, usize, f64)> {
        let heat = self.heat.as_mut()?;
        let en = heat.radiate_between(&self.t, patches, rays)?;
        Some((en.patches(), en.rays, en.shared()))
    }

    /// Sets the heat made in each element to q + qt·T (W/mm³ and W/(mm³·K), T in °C; qt empty: none), heat_set first:
    /// a current's, which moves with its conductor's resistance as it warms. False before heat_set.
    pub fn heat_made(&mut self, q: Vec<f64>, qt: Vec<f64>) -> bool {
        let Some(heat) = self.heat.as_mut() else { return false };
        heat.set_made(q, qt);
        true
    }

    /// Each element's conductivity for currents through the part (S/mm; 0 where it does not conduct), every current's.
    pub fn current_sigma(&mut self, sigma: Vec<f64>) {
        match &mut self.currents {
            Some(c) => c.set_sigma(sigma),
            None => self.currents = Some(Currents::new(sigma)),
        }
    }

    /// A current from the nodes `from` to the nodes `to` (current_sigma first): its number, or None where no conductor
    /// joins them (or before current_sigma).
    pub fn current_add(&mut self, from: &[u32], to: &[u32]) -> Option<usize> {
        self.currents.as_mut()?.add(&self.t, from, to, &[], &[])
    }

    /// Current i's potential with 1 V across it (each node's), the conductance between its ends (S), the iterations
    /// and whether it converged.
    pub fn current_solve(&mut self, i: usize, tol: f64, max: usize) -> Option<(Vec<f64>, f64, usize, bool)> {
        let c = self.currents.as_mut()?;
        (i < c.len()).then(|| c.solve(&self.t, i, tol, max))
    }

    /// The heat a potential (each node's, V) makes in each element (W), and how dense its current runs there (A/mm²).
    pub fn current_power(&self, phi: &[f64]) -> Option<(Vec<f64>, Vec<f64>)> {
        let c = self.currents.as_ref()?;
        Some((c.power(&self.t, phi), c.density(&self.t, phi)))
    }

    /// The steady temperatures from `start` (heat_set first; None before).
    pub fn heat_steady(&mut self, start: &[f64], tol: f64, max: usize) -> Option<HeatSolve> {
        let heat = self.heat.as_mut()?;
        Some(heat.steady(&self.t, start, tol, max))
    }

    /// Starts a warm-up of `end` seconds from `start` °C, its steps' error kept to rtol of how far the temperatures have
    /// moved, its steps landing on the moments `stops` (heat_set first; false before).
    pub fn warm_begin(&mut self, end: f64, start: f64, rtol: f64, stops: Vec<f64>) -> bool {
        let Some(heat) = self.heat.as_ref() else { return false };
        let mut w = heat.warm_begin(&self.t, end, start, rtol);
        w.stops = stops;
        self.warm = Some(w);
        true
    }

    /// Up to n steps of the warm-up; false once it has reached its end (or there is none).
    pub fn warm_step(&mut self, n: usize, tol: f64, max: usize) -> bool {
        let (Some(heat), Some(w)) = (self.heat.as_mut(), self.warm.as_mut()) else { return false };
        for _ in 0..n {
            if !heat.warm_step(&self.t, w, tol, max) {
                return false;
            }
        }
        !w.done()
    }

    /// Where the heat goes at the temperatures temps: made, into films, out by radiation, into the held nodes (W).
    pub fn heat_balance(&self, temps: &[f64]) -> Option<[f64; 4]> {
        Some(self.heat.as_ref()?.balance(&self.t, temps))
    }

    /// sample() at many points (3 numbers each), on the threads, into out (10 numbers a point: 1 where found in an
    /// element, 1 and how far outside it where only near one (along the normal of the face it is furthest past), else
    /// 0 and zeros; the movement; the stress). Where an assembly's parts each find a point, the page takes the one it is
    /// least outside of.
    pub fn sample_all(&mut self, pts: &[f64], u: &[f64], ns: &[[f64; 6]], out: &mut [f64]) {
        if self.find.is_none() {
            self.find = Some(Locator::new(&self.t, self.h));
        }
        let (t, find) = (&self.t, self.find.as_ref().unwrap());
        let oo = Out(out.as_mut_ptr());
        par::ranges(pts.len() / 3, 512, &|a, b| {
            // the element the last point was in: the next is often in it too (see Locator::locate_near)
            let mut last = usize::MAX;
            for i in a..b {
                // SAFETY: point i's ten numbers are its own
                let r = unsafe { std::slice::from_raw_parts_mut(oo.at().add(10 * i), 10) };
                match find.locate_near(t, [pts[3 * i], pts[3 * i + 1], pts[3 * i + 2]], last) {
                    Some((k, l)) => {
                        last = k;
                        let (d, s) = interpolate(t, k, l, u, ns);
                        let raw = Locator::coords(t, k, [pts[3 * i], pts[3 * i + 1], pts[3 * i + 2]]);
                        let j = (1..4).fold(0, |j, q| if raw[q] < raw[j] { q } else { j });
                        let g = t.grad[k][j];
                        r[0] = if raw[j] < 0.0 { 1.0 - raw[j] / (g[0] * g[0] + g[1] * g[1] + g[2] * g[2]).sqrt() } else { 1.0 };
                        r[1..4].copy_from_slice(&d);
                        r[4..10].copy_from_slice(&s);
                    }
                    None => r.fill(0.0),
                }
            }
        });
    }
}

/// The movement and the stress at barycentric point l of element k, through its quadratic shapes.
fn interpolate(t: &Tet10, k: usize, l: [f64; 4], u: &[f64], ns: &[[f64; 6]]) -> ([f64; 3], [f64; 6]) {
    let n = shapes(l);
    let mut d = [0.0; 3];
    let mut s = [0.0; 6];
    for (i, &v) in t.el[k].iter().enumerate() {
        for c in 0..3 {
            d[c] += n[i] * u[3 * v as usize + c];
        }
        for c in 0..6 {
            s[c] += n[i] * ns[v as usize][c];
        }
    }
    (d, s)
}

/// Elements by the boxes of a grid they overlap, to find the one a point is in.
/// The eigen search's A and B: K (+ K_G under loads) and M for the frequencies; K_G and K for buckling.
#[allow(clippy::type_complexity)]
fn eig_ops<'a>(t: &'a Tet10, what: &'a Eig) -> (Box<dyn FnMut(&[f64], &mut [f64]) + 'a>, Box<dyn FnMut(&[f64], &mut [f64]) + 'a>) {
    match what {
        Eig::Modes { rho, under } => {
            let mut z = Vec::new();
            let a = move |x: &[f64], y: &mut [f64]| {
                t.apply(x, y);
                if let Some(g) = under {
                    z.resize(x.len(), 0.0);
                    g.apply(t, x, &mut z);
                    par::chunks(y, &|o, c| {
                        for (i, v) in c.iter_mut().enumerate() {
                            *v += z[o + i];
                        }
                    });
                }
            };
            (Box::new(a), Box::new(move |x: &[f64], y: &mut [f64]| t.mass_apply(rho, x, y)))
        }
        Eig::Buckle { g } => (Box::new(move |x: &[f64], y: &mut [f64]| g.apply(t, x, y)), Box::new(move |x: &[f64], y: &mut [f64]| t.apply(x, y))),
    }
}

pub(crate) struct Locator {
    lo: [f64; 3],
    cell: f64,
    n: [usize; 3],
    first: Vec<u32>,
    list: Vec<u32>,
}

/// The rings of boxes round a point's own that Locator::locate searches for an element it is in or least outside of.
pub(crate) const NEAR: usize = 2;

impl Locator {
    pub(crate) fn new(t: &Tet10, h: f64) -> Locator {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for p in &t.x {
            for a in 0..3 {
                lo[a] = lo[a].min(p[a]);
                hi[a] = hi[a].max(p[a]);
            }
        }
        let cell = h.max(1e-9);
        let n = [0, 1, 2].map(|a| (((hi[a] - lo[a]) / cell).floor() as usize + 1).max(1));
        let range = |q: &[u32; 10]| {
            let mut a = [usize::MAX; 3];
            let mut b = [0usize; 3];
            for &v in &q[..4] {
                let p = t.x[v as usize];
                for k in 0..3 {
                    let c = (((p[k] - lo[k]) / cell).floor().max(0.0) as usize).min(n[k] - 1);
                    a[k] = a[k].min(c);
                    b[k] = b[k].max(c);
                }
            }
            (a, b)
        };
        let cells = n[0] * n[1] * n[2];
        let each_cell = |q: &[u32; 10], f: &mut dyn FnMut(usize)| {
            let (a, b) = range(q);
            for z in a[2]..=b[2] {
                for y in a[1]..=b[1] {
                    for x in a[0]..=b[0] {
                        f(x + n[0] * (y + n[1] * z));
                    }
                }
            }
        };
        // on the threads where a count per cell for each costs little room: each piece of elements counts its own in
        // each cell, the places then go cell by cell and piece by piece, so a cell's elements come in order as on one
        let ne = t.el.len();
        let p = par::pieces_for(ne);
        let p = if p > 1 && p * cells <= 8 * ne { p } else { 1 };
        let mut at = vec![0u32; p * cells];
        let ao = Out(at.as_mut_ptr());
        par::each_piece(p, &|i| {
            // SAFETY: piece i's own row of `at`
            let a = unsafe { std::slice::from_raw_parts_mut(ao.at().add(i * cells), cells) };
            par::blocks(ne * i / p, ne * (i + 1) / p, 4096, &mut |k0, k1| {
                for q in &t.el[k0..k1] {
                    each_cell(q, &mut |c| a[c] += 1);
                }
            });
        });
        let mut first = vec![0u32; cells + 1];
        let mut sum = 0u32;
        for c in 0..cells {
            first[c] = sum;
            for i in 0..p {
                let k = at[i * cells + c];
                at[i * cells + c] = sum;
                sum += k;
            }
        }
        first[cells] = sum;
        let mut list = vec![0u32; sum as usize];
        let lo_ = Out(list.as_mut_ptr());
        par::each_piece(p, &|i| {
            // SAFETY: piece i's own row of `at`, and the places it hands out are its own
            let a = unsafe { std::slice::from_raw_parts_mut(ao.at().add(i * cells), cells) };
            par::blocks(ne * i / p, ne * (i + 1) / p, 4096, &mut |k0, k1| {
                for (k, q) in t.el[k0..k1].iter().enumerate() {
                    each_cell(q, &mut |c| {
                        unsafe { *lo_.at().add(a[c] as usize) = (k0 + k) as u32 };
                        a[c] += 1;
                    });
                }
            });
        });
        Locator { lo, cell, n, first, list }
    }

    /// The element p is in and its barycentric coordinates there (none under −1e-9), or None where it is in none.
    pub(crate) fn inside(&self, t: &Tet10, p: [f64; 3]) -> Option<(usize, [f64; 4])> {
        let (k, _) = self.locate(t, p)?;
        let l = Self::coords(t, k, p);
        l.iter().all(|&v| v >= -1e-9).then_some((k, l))
    }

    /// The element p is in, or (outside every element nearby) the nearest, with p's coordinates clamped into it.
    pub(crate) fn nearest(&self, t: &Tet10, p: [f64; 3]) -> Option<(usize, [f64; 4])> {
        self.locate(t, p)
    }

    /// The barycentric coordinates of p in element k.
    #[inline]
    fn coords(t: &Tet10, k: usize, p: [f64; 3]) -> [f64; 4] {
        let g = &t.grad[k];
        let x0 = t.x[t.el[k][0] as usize];
        let d = [p[0] - x0[0], p[1] - x0[1], p[2] - x0[2]];
        let l1 = g[1][0] * d[0] + g[1][1] * d[1] + g[1][2] * d[2];
        let l2 = g[2][0] * d[0] + g[2][1] * d[1] + g[2][2] * d[2];
        let l3 = g[3][0] * d[0] + g[3][1] * d[1] + g[3][2] * d[2];
        [1.0 - l1 - l2 - l3, l1, l2, l3]
    }

    /// locate, trying element `hint` first (usize::MAX: none): a point well inside it (every coordinate over 1e-9) is
    /// in no other element, so locate would come to it too.
    fn locate_near(&self, t: &Tet10, p: [f64; 3], hint: usize) -> Option<(usize, [f64; 4])> {
        self.locate_near_within(t, p, hint, NEAR)
    }

    /// locate_near searching `near` rings of boxes round the point's own.
    fn locate_near_within(&self, t: &Tet10, p: [f64; 3], hint: usize, near: usize) -> Option<(usize, [f64; 4])> {
        if hint < t.el.len() {
            let l = Self::coords(t, hint, p);
            if l.iter().all(|&v| v > 1e-9) {
                return Some((hint, Self::settle(l)));
            }
        }
        self.locate_within(t, p, near)
    }

    fn locate(&self, t: &Tet10, p: [f64; 3]) -> Option<(usize, [f64; 4])> {
        self.locate_within(t, p, NEAR)
    }

    fn locate_within(&self, t: &Tet10, p: [f64; 3], near: usize) -> Option<(usize, [f64; 4])> {
        let c = [0, 1, 2].map(|a| ((p[a] - self.lo[a]) / self.cell).floor() as i64);
        let mut best: Option<(f64, usize, [f64; 4])> = None;
        // the point's own box, then the boxes round it while nothing holds it
        for r in 0..=near as i64 {
            for z in c[2] - r..=c[2] + r {
                for y in c[1] - r..=c[1] + r {
                    for x in c[0] - r..=c[0] + r {
                        // only the shell at distance r
                        if (x - c[0]).abs().max((y - c[1]).abs()).max((z - c[2]).abs()) != r {
                            continue;
                        }
                        if x < 0 || y < 0 || z < 0 || x >= self.n[0] as i64 || y >= self.n[1] as i64 || z >= self.n[2] as i64 {
                            continue;
                        }
                        let cell = x as usize + self.n[0] * (y as usize + self.n[1] * z as usize);
                        for &k in &self.list[self.first[cell] as usize..self.first[cell + 1] as usize] {
                            let k = k as usize;
                            let l = Self::coords(t, k, p);
                            let out = -l.iter().cloned().fold(0.0, f64::min);
                            if best.is_none_or(|b| out < b.0) {
                                best = Some((out, k, l));
                                // inside it: none after can be further in (out is never under 0), so it is the one
                                if out <= 0.0 {
                                    return Some((k, Self::settle(l)));
                                }
                            }
                        }
                    }
                }
            }
            if best.is_some_and(|b| b.0 <= 1e-9) {
                break;
            }
        }
        // a point outside every element nearby: clamp it into the nearest
        best.map(|(_, k, l)| (k, Self::settle(l)))
    }

    /// Barycentric coordinates made non-negative and scaled to add up to 1 (for a point outside, into the element).
    #[inline]
    fn settle(l: [f64; 4]) -> [f64; 4] {
        let mut l = l.map(|v| v.max(0.0));
        let s: f64 = l.iter().sum();
        for v in l.iter_mut() {
            *v /= s;
        }
        l
    }
}

fn cross3(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

/// The part as crate::path follows it: the tangent solved by conjugate gradients, preconditioned by the multigrid
/// drawn on the part as bent where it has turned far (else hold()'s).
impl PathModel for Model {
    fn held(&self) -> &[bool] {
        &self.held
    }

    fn forces(&mut self, u: &[f64]) -> Vec<f64> {
        self.large_at(u)
    }

    fn tangent_solve(&mut self, b: &[f64], x0: &[f64], tol: f64) -> (Vec<f64>, usize, bool) {
        let most = 4 * b.len().min(5000);
        self.large_solve(b, x0, tol, most)
    }

    fn peak(&self, u: &[f64]) -> (f64, [f64; 3]) {
        self.t.large_peak(u)
    }

    /// The part turned far since its preconditioner was drawn: drawn again where it is now (hold()'s multigrid is of
    /// the part as drawn, and serves less well the further its elements turn from that).
    fn settled(&mut self, r: &mut LargeRun) {
        let since = match self.bent.as_ref() {
            Some(b) => self.t.large_turn(&b.2, &r.u),
            None => self.t.large_turn(&vec![0.0; r.u.len()], &r.u),
        };
        if since > REDRAW_TURN.to_radians().sin() {
            let tb = self.t.moved_by(&r.u);
            let mg = Multigrid::new(&tb, &self.held, 2);
            self.bent = Some((tb, mg, r.u.clone()));
            r.redrawn += 1;
        }
    }
}
