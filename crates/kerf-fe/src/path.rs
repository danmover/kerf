//! Following a part's load past its buckling load (step 5.7 of Kerf v2): the loads b stepped up from nothing, then
//! the control point's movement along its buckled way stepped and the load factor found for each, by a bordered
//! Newton's method (displacement control: past a buckling load and a collapse alike, where the load goes no higher).
//! The same for solids (tet::study::Model, quadratic tetrahedra, their tangent solved by conjugate gradients) and
//! thin walls (shell::model::ShellModel, its tangent factored): each gives its internal forces and solves on its
//! tangent (PathModel), and this keeps the steps.

use crate::tet::par;

/// One point of a large-deflection path: the load factor, how far the control point has moved along the way its
/// buckled shape moves it (mm), its whole movement, and the largest von Mises stress anywhere (MPa) with where; and
/// the path's Newton and conjugate gradient iterations so far.
#[derive(Clone, Debug)]
pub struct PathPoint {
    pub lam: f64,
    pub along: f64,
    pub moved: [f64; 3],
    pub peak: f64,
    pub peak_at: [f64; 3],
    pub newtons: usize,
    pub cgs: usize,
}

/// Why a path ended.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PathEnd {
    /// it reached the load factor it was to go to
    Reached,
    /// the load it carries fell from its largest: past a collapse
    Collapsed,
    /// the control point moved as far as it was to
    Far,
    /// the steps would not settle however small
    Stuck,
}

/// What a path needs of the model it follows.
pub trait PathModel {
    /// the freedoms held (their movements stay as they are)
    fn held(&self) -> &[bool];
    /// the internal forces at the movements u (every freedom), the tangent of the next solves taken there
    fn forces(&mut self, u: &[f64]) -> Vec<f64>;
    /// K_T·x = b on the tangent forces() last took (held rows of b ignored), from x0, to tol of b: x, the work it took
    /// (iterations), and whether it broke off (the tangent no longer positive, or the solve short of tol)
    fn tangent_solve(&mut self, b: &[f64], x0: &[f64], tol: f64) -> (Vec<f64>, usize, bool);
    /// the largest von Mises stress at the movements u (MPa) and where (0 where the model leaves stresses to its study)
    fn peak(&self, u: &[f64]) -> (f64, [f64; 3]);
    /// a step settled and the path goes on (r.u where it settled): for the model's own upkeep (a preconditioner drawn
    /// again on the part as bent)
    fn settled(&mut self, _r: &mut LargeRun) {}
}

/// A large-deflection path under way.
pub struct LargeRun {
    pub b: Vec<f64>,
    pub ctrl: usize,
    /// freedoms a node (3: moves; 6: moves and turns): the control point's moves are at stride·ctrl
    pub stride: usize,
    pub dir: [f64; 3],
    /// where to stop: the load factor to reach, and how far the control point may move
    pub upto: f64,
    pub far: f64,
    /// the residual a step settles to (of the loads')
    pub tol: f64,
    pub u: Vec<f64>,
    pub lam: f64,
    /// the last state settled, and the one before it (the predictor's secant)
    pub last: (Vec<f64>, f64),
    pub before: Option<(Vec<f64>, f64)>,
    /// the step in the control point's movement next taken, the smallest it may shrink to, and which way the steps
    /// go (the way the first step, by the load, moved it)
    pub step: f64,
    pub least: f64,
    pub sense: f64,
    /// the state of the step under way: its target movement (none: a step to `upto` by the load), Newton iterations
    pub target: Option<f64>,
    pub newton: usize,
    pub last_res: f64,
    /// K_T⁻¹·b last found (its next solve starts there)
    pub c: Vec<f64>,
    pub path: Vec<PathPoint>,
    pub end: Option<PathEnd>,
    /// totals: steps taken and thrown back, Newton iterations, solver iterations (all, and those for K_T⁻¹·b), and
    /// how often the preconditioner was drawn again on the part as bent
    pub steps: usize,
    pub rejected: usize,
    pub newtons: usize,
    pub cgs: usize,
    pub cgs_b: usize,
    pub redrawn: usize,
}

impl LargeRun {
    /// A path under the loads b (held entries ignored), from nothing moved: a first step by the load to the factor
    /// `first`, then steps in how far node `ctrl` moves along `dir` (a unit), each found with its load factor,
    /// doubling while they settle quickly; to the factor `upto`, or until that node has moved `far` (mm), or past a
    /// collapse. Steps settle to a residual of tol of the loads.
    #[allow(clippy::too_many_arguments)]
    pub fn new(b: &[f64], held: &[bool], ctrl: usize, stride: usize, dir: [f64; 3], first: f64, upto: f64, far: f64, tol: f64) -> LargeRun {
        let n = b.len();
        assert_eq!(held.len(), n);
        let b: Vec<f64> = (0..n).map(|i| if held[i] { 0.0 } else { b[i] }).collect();
        LargeRun {
            b,
            ctrl,
            stride,
            dir,
            upto,
            far,
            tol,
            u: vec![0.0; n],
            lam: first.min(upto),
            last: (vec![0.0; n], 0.0),
            before: None,
            step: 0.0,
            least: 0.0,
            sense: 1.0,
            target: None,
            newton: 0,
            last_res: f64::INFINITY,
            c: vec![0.0; n],
            path: vec![PathPoint { lam: 0.0, along: 0.0, moved: [0.0; 3], peak: 0.0, peak_at: [0.0; 3], newtons: 0, cgs: 0 }],
            end: None,
            steps: 0,
            rejected: 0,
            newtons: 0,
            cgs: 0,
            cgs_b: 0,
            redrawn: 0,
        }
    }

    /// How far the movements u take the control point along its way.
    pub fn along(&self, u: &[f64]) -> f64 {
        let b = self.stride * self.ctrl;
        u[b] * self.dir[0] + u[b + 1] * self.dir[1] + u[b + 2] * self.dir[2]
    }

    /// One Newton iteration of the step under way (a step settled starts the next); false once the path has ended.
    pub fn step<M: PathModel>(&mut self, m: &mut M) -> bool {
        if self.end.is_some() {
            return false;
        }
        let n = self.u.len();
        let f = m.forces(&self.u);
        let held = m.held();
        let res: Vec<f64> = (0..n).map(|i| if held[i] { 0.0 } else { self.lam * self.b[i] - f[i] }).collect();
        let bn = self.lam.abs().max(1e-300) * par::norm(&self.b);
        let rel = par::norm(&res) / bn;
        if rel <= self.tol {
            self.settled(m);
        } else if self.newton >= 10 || (self.newton >= 3 && rel > 2.0 * self.last_res) || !rel.is_finite() {
            self.back(false);
        } else {
            let (a, ka, broke_a) = m.tangent_solve(&res, &vec![0.0; n], 1e-4);
            self.cgs += ka;
            let mut broke = broke_a;
            match self.target {
                Some(want) => {
                    let (c, kc, broke_c) = m.tangent_solve(&self.b, &self.c, (100.0 * self.tol).clamp(1e-6, 1e-4));
                    self.cgs += kc;
                    self.cgs_b += kc;
                    broke |= broke_c;
                    let ec = self.along(&c);
                    if !broke && ec.abs() > 1e-300 {
                        let dl = (want - self.along(&self.u) - self.along(&a)) / ec;
                        for i in 0..n {
                            self.u[i] += a[i] + dl * c[i];
                        }
                        self.lam += dl;
                        self.c = c;
                    } else {
                        broke = true;
                    }
                }
                None => {
                    for i in 0..n {
                        self.u[i] += a[i];
                    }
                }
            }
            self.newton += 1;
            self.newtons += 1;
            self.last_res = rel;
            if broke {
                self.back(true);
            }
        }
        self.end.is_none()
    }

    /// A step settled: kept on the path, and the next begun (or the path ended).
    fn settled<M: PathModel>(&mut self, m: &mut M) {
        self.steps += 1;
        let along = self.along(&self.u);
        let b = self.stride * self.ctrl;
        let (peak, peak_at) = m.peak(&self.u);
        let was = self.path.last().map_or(0.0, |p| p.lam);
        self.path.push(PathPoint { lam: self.lam, along, moved: [self.u[b], self.u[b + 1], self.u[b + 2]], peak, peak_at, newtons: self.newtons, cgs: self.cgs });
        let quick = self.newton;
        self.before = Some(std::mem::replace(&mut self.last, (self.u.clone(), self.lam)));
        self.newton = 0;
        self.last_res = f64::INFINITY;
        if self.target.is_none() && self.lam >= self.upto * (1.0 - 1e-12) {
            self.end = Some(PathEnd::Reached);
            return;
        }
        if self.target.is_some() && self.lam < was {
            self.end = Some(PathEnd::Collapsed);
            return;
        }
        if along.abs() >= self.far {
            self.end = Some(PathEnd::Far);
            return;
        }
        if self.target.is_none() {
            // the first step, by the load: the steps in the movement begin at the movement it made
            self.step = along.abs().max(1e-12 * self.far);
            self.least = 1e-4 * self.step;
            self.sense = if along < 0.0 { -1.0 } else { 1.0 };
        } else {
            self.step *= if quick <= 2 { 2.0 } else if quick <= 4 { 1.25 } else { 0.7 };
        }
        m.settled(self);
        self.next();
    }

    /// A step that would not settle: back to the last settled state, the step halved; the path ends where it cannot
    /// shrink further (a collapse where the tangent stopped being positive).
    fn back(&mut self, broke: bool) {
        self.rejected += 1;
        self.newton = 0;
        self.last_res = f64::INFINITY;
        if self.before.is_none() {
            // the first step, by the load: half as far
            self.u.copy_from_slice(&self.last.0);
            self.lam *= 0.5;
            if self.rejected > 30 {
                self.end = Some(PathEnd::Stuck);
            }
            return;
        }
        self.step /= 2.0;
        if self.step < self.least {
            self.u.copy_from_slice(&self.last.0);
            self.lam = self.last.1;
            self.end = Some(if broke { PathEnd::Collapsed } else { PathEnd::Stuck });
            return;
        }
        self.next();
    }

    /// The next step's start: the last two settled states' secant carried on to the next movement (or, where it
    /// would carry the load factor past upto, to upto by the load).
    fn next(&mut self) {
        let Some((u0, l0)) = self.before.as_ref() else { return };
        let l0 = *l0;
        let (u1, l1) = (&self.last.0, self.last.1);
        let (d0, d1) = (self.along(u0), self.along(u1));
        let s = if (d1 - d0).abs() > 1e-300 { self.sense * self.step / (d1 - d0) } else { 1.0 };
        let lp = l1 + s * (l1 - l0);
        if lp >= self.upto && l1 > l0 {
            let s = (self.upto - l1) / (l1 - l0);
            self.u = u1.iter().zip(u0).map(|(a, b)| a + s * (a - b)).collect();
            self.lam = self.upto;
            self.target = None;
        } else {
            self.u = u1.iter().zip(u0).map(|(a, b)| a + s * (a - b)).collect();
            self.lam = lp;
            self.target = Some(d1 + self.sense * self.step);
        }
    }
}
