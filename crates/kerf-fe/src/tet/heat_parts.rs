//! Heat through parts that touch (step 5.8 of Kerf v2): the parts meshed each on its own (study::Model) and solved as
//! one mesh (Tet10::join), heat passing between them where they touch as through one piece (the follower's
//! temperatures tied to the part it lies on, as a glued joint's movements are: joined.rs) or through a contact
//! conductance (a film between the two faces). Every number a node, face or part in and out is over all the parts'
//! nodes, faces or the parts in turn, as the parts were given.

use super::current::Currents;
use super::heat::{Heat, HeatSolve, Joins, Warm};
use super::joined::{heat_rows, touches, HeatFace, Pair, Row, Ties};
use super::tet10::Tet10;

/// Parts that touch, for heat.
pub struct HeatParts {
    /// the parts' meshes as one; per node over all the parts' nodes in turn, its number in it
    pub t: Tet10,
    perm: Vec<u32>,
    /// each part's first node, element and boundary face over all the parts' in turn (parts + 1 numbers each)
    pub first: Vec<usize>,
    pub efirst: Vec<usize>,
    pub ffirst: Vec<usize>,
    /// the pairs of parts that touch: the part followed, the part that follows it, its nodes that touch, and the area of
    /// its faces whose corners all touch (mm²)
    pub pairs: Vec<Pair>,
    /// per boundary face in turn: whether it lies on another part (inside the assembly: no film, no radiation)
    pub buried: Vec<bool>,
    /// the followers' rows and the corners' (over the whole mesh's numbering), and the faces through a conductance;
    /// for current, where it differs (new_with), the rows of the parts it passes between as through one piece
    rows: Vec<Row>,
    crows: Vec<Row>,
    pub faces: Vec<HeatFace>,
    erows: Option<(Vec<Row>, Vec<Row>)>,
    pub heat: Option<Heat>,
    pub warm: Option<Warm>,
    pub currents: Option<Currents>,
}

impl HeatParts {
    /// The parts (each with its lattice spacing h), heat passing between two that touch through the contact
    /// conductance hc(the part followed, the part that follows it) (W/(mm²·K); ∞: as one piece).
    pub fn new(parts: &[&Tet10], h: &[f64], hc: &dyn Fn(u32, u32) -> f64) -> HeatParts {
        HeatParts::new_with(parts, h, hc, None)
    }

    /// As new, and current passing between two parts that touch as through one piece where ec(the part followed, the
    /// part that follows it) is infinite, and not at all where it is 0 (a thermal pad or paste between them).
    pub fn new_with(parts: &[&Tet10], h: &[f64], hc: &dyn Fn(u32, u32) -> f64, ec: Option<&dyn Fn(u32, u32) -> f64>) -> HeatParts {
        let np = parts.len();
        let (mut first, mut efirst, mut ffirst) = (vec![0usize; np + 1], vec![0usize; np + 1], vec![0usize; np + 1]);
        for (k, t) in parts.iter().enumerate() {
            first[k + 1] = first[k] + t.nodes();
            efirst[k + 1] = efirst[k] + t.el.len();
            ffirst[k + 1] = ffirst[k] + t.faces.len();
        }
        let (tc, inside, pairs, buried) = touches(parts, h);
        let (rows, crows, faces) = heat_rows(parts, h, &tc, &inside, hc);
        let erows = ec.map(|ec| heat_rows(parts, h, &tc, &inside, ec));
        let (t, perm) = Tet10::join(parts);
        let map = |rs: Vec<Row>| -> Vec<Row> { rs.into_iter().map(|(d, r, c)| (perm[d as usize], r.into_iter().map(|(j, w)| (perm[j as usize], w)).collect(), c)).collect() };
        let (rows, crows) = (map(rows), map(crows));
        let erows = erows.map(|(r, c, _)| (map(r), map(c)));
        let faces = faces
            .into_iter()
            .map(|mut f| {
                for r in f.rows.iter_mut().chain(f.rows1.iter_mut()) {
                    for e in r.iter_mut() {
                        e.0 = perm[e.0 as usize];
                    }
                }
                f
            })
            .collect();
        HeatParts { t, perm, first, efirst, ffirst, pairs, buried: buried.into_iter().flatten().collect(), rows, crows, faces, erows, heat: None, warm: None, currents: None }
    }

    /// All the parts' nodes.
    pub fn nodes(&self) -> usize {
        self.perm.len()
    }

    /// The nodes whose temperatures follow another part's (before any is held: heat_set holds none so).
    pub fn followers(&self) -> usize {
        self.rows.len()
    }

    /// One number a node in turn, over the whole mesh's numbering.
    pub fn to_whole(&self, v: &[f64]) -> Vec<f64> {
        let mut out = vec![0.0; v.len()];
        for (i, &p) in self.perm.iter().enumerate() {
            out[p as usize] = v[i];
        }
        out
    }

    /// One number a node of the whole mesh, in turn.
    pub fn to_turn(&self, v: &[f64]) -> Vec<f64> {
        self.perm.iter().map(|&p| v[p as usize]).collect()
    }

    /// Sets the heat problem: per part its conductivity (W/(mm·K)), heat capacity (J/(mm³·K)) and heat made (W/mm³);
    /// per boundary face in turn its film (W/(mm²·K)) and the film's air (°C), emissivity and heat let in (W/mm²); the
    /// surroundings' temperature for radiation (°C); per node in turn the temperature it is held at (NaN: free). A
    /// node held follows nothing.
    #[allow(clippy::too_many_arguments)]
    pub fn heat_set(&mut self, k: &[f64], rc: &[f64], q: &[f64], h: Vec<f64>, ta: Vec<f64>, eps: Vec<f64>, flux: Vec<f64>, amb: f64, fixed: &[f64]) {
        let np = self.first.len() - 1;
        let per = |v: &[f64]| -> Vec<f64> { (0..np).flat_map(|p| std::iter::repeat_n(v[p], self.efirst[p + 1] - self.efirst[p])).collect() };
        let fixed = self.to_whole(fixed);
        let free = |r: &&Row| !fixed[r.0 as usize].is_finite();
        let nn = self.t.nodes();
        let ties = Ties::resolved(self.rows.iter().filter(free).cloned().collect(), nn);
        let cties = Ties::resolved(self.crows.iter().filter(free).cloned().collect(), self.t.corners);
        let heat = Heat::new(&self.t, per(k), per(rc), per(q), h, ta, eps, flux, Vec::new(), amb, fixed);
        self.heat = Some(heat.joined(Joins { ties, cties, faces: self.faces.clone() }));
        self.warm = None;
    }

    /// Radiation between the faces that see one another, of one part or of different parts (heat_set first), in about
    /// `patches` patches from about `rays` rays: its patches, the rays traced, and the share of the radiating faces'
    /// view that falls on other faces; None where no face sees another (each then radiating to the surroundings alone).
    pub fn heat_radiate(&mut self, patches: usize, rays: usize) -> Option<(usize, usize, f64)> {
        let heat = self.heat.as_mut()?;
        let en = heat.radiate_between(&self.t, patches, rays)?;
        Some((en.patches(), en.rays, en.shared()))
    }

    /// Sets the heat made in each element (in turn over the parts) to q + qt·T (W/mm³ and W/(mm³·K), T in °C; qt
    /// empty: none), heat_set first: a current's, which moves with its conductor's resistance. False before heat_set.
    pub fn heat_made(&mut self, q: Vec<f64>, qt: Vec<f64>) -> bool {
        let Some(heat) = self.heat.as_mut() else { return false };
        heat.set_made(q, qt);
        true
    }

    /// Each element's conductivity (in turn over the parts) for currents through them (S/mm; 0 where it does not
    /// conduct), every current's.
    pub fn current_sigma(&mut self, sigma: Vec<f64>) {
        match &mut self.currents {
            Some(c) => c.set_sigma(sigma),
            None => self.currents = Some(Currents::new(sigma)),
        }
    }

    /// A current from the nodes `from` to the nodes `to` (each in turn over the parts' nodes; current_sigma first),
    /// passing between parts that touch where new_with lets it: its number, or None where no conductor joins them.
    pub fn current_add(&mut self, from: &[u32], to: &[u32]) -> Option<usize> {
        let whole = |v: &[u32]| -> Vec<u32> { v.iter().map(|&n| self.perm[n as usize]).collect() };
        let (from, to) = (whole(from), whole(to));
        let (rows, crows) = self.erows.as_ref().map_or((&self.rows, &self.crows), |(r, c)| (r, c));
        self.currents.as_mut()?.add(&self.t, &from, &to, rows, crows)
    }

    /// Current i's potential with 1 V across it (each node's in turn), the conductance between its ends (S), the
    /// iterations and whether it converged.
    pub fn current_solve(&mut self, i: usize, tol: f64, max: usize) -> Option<(Vec<f64>, f64, usize, bool)> {
        let c = self.currents.as_mut()?;
        if i >= c.len() {
            return None;
        }
        let (phi, g, it, ok) = c.solve(&self.t, i, tol, max);
        Some((self.to_turn(&phi), g, it, ok))
    }

    /// The heat a potential (each node's in turn, V) makes in each element (W), and how dense its current runs there
    /// (A/mm²).
    pub fn current_power(&self, phi: &[f64]) -> Option<(Vec<f64>, Vec<f64>)> {
        let c = self.currents.as_ref()?;
        let phi = self.to_whole(phi);
        Some((c.power(&self.t, &phi), c.density(&self.t, &phi)))
    }

    /// The steady temperatures (one a node in turn) from `start` (heat_set first; None before).
    pub fn heat_steady(&mut self, start: &[f64], tol: f64, max: usize) -> Option<HeatSolve> {
        let start = self.to_whole(start);
        let heat = self.heat.as_mut()?;
        let mut s = heat.steady(&self.t, &start, tol, max);
        s.temps = self.to_turn(&s.temps);
        Some(s)
    }

    /// Starts a warm-up of `end` seconds from `start` °C, its steps' error kept to rtol of how far the temperatures
    /// have moved, its steps landing on the moments `stops` (heat_set first; false before).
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

    /// The temperatures the warm-up has reached, one a node in turn.
    pub fn warm_temps(&self) -> Option<Vec<f64>> {
        Some(self.to_turn(self.warm.as_ref()?.temps()))
    }

    /// Where the heat goes at the temperatures temps (one a node in turn): made, into films, out by radiation, into
    /// the held nodes (W).
    pub fn heat_balance(&self, temps: &[f64]) -> Option<[f64; 4]> {
        Some(self.heat.as_ref()?.balance(&self.t, &self.to_whole(temps)))
    }
}
