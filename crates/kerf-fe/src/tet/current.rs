//! Current through conducting parts (step 5.8 of Kerf v2), on a heat study's mesh: each current's potential between
//! its two ends held at 1 and 0 V, Laplace's equation with each element's conductivity σ (S/mm), the heat operator
//! with σ for k and nothing else (heat.rs); the conductance between the ends (the heat at 1 V, Σ σ·∫|∇φ|² dV); and the
//! heat any potential makes in each element (J·E) and how dense its current runs there. Parts that touch pass current
//! where their joints let it (the followers' rows of heat_parts.rs, as one piece); a node the current cannot reach
//! from either end (in a part that does not conduct, or in metal that touches neither end's) is held at 0 V, out of
//! the problem.

use super::heat::{Heat, Joins};
use super::joined::{Row, Ties};
use super::tet10::Tet10;

/// The currents through a mesh's conductors.
pub struct Currents {
    /// per element its conductivity, S/mm (0: it does not conduct)
    pub sigma: Vec<f64>,
    /// per current its potential's problem, the last potential found (each node's, V with 1 V across), and the
    /// residual its first solve began with (what the later ones, from the last potential, are judged against)
    ends: Vec<Heat>,
    last: Vec<Vec<f64>>,
    scale: Vec<f64>,
}

/// The root of v's set (halving the path on the way).
fn find(root: &mut [u32], mut v: u32) -> u32 {
    while root[v as usize] != v {
        root[v as usize] = root[root[v as usize] as usize];
        v = root[v as usize];
    }
    v
}

fn unite(root: &mut [u32], a: u32, b: u32) {
    let (ra, rb) = (find(root, a), find(root, b));
    if ra != rb {
        root[ra.max(rb) as usize] = ra.min(rb);
    }
}

impl Currents {
    /// No currents yet, each element conducting as `sigma` says (S/mm).
    pub fn new(sigma: Vec<f64>) -> Currents {
        Currents { sigma, ends: Vec::new(), last: Vec::new(), scale: Vec::new() }
    }

    /// How many currents.
    pub fn len(&self) -> usize {
        self.ends.len()
    }

    pub fn is_empty(&self) -> bool {
        self.ends.is_empty()
    }

    /// A current from the nodes `from` (held at 1 V) to the nodes `to` (0 V), through the conducting elements and,
    /// for parts that touch, the followers' rows (rows, over all the nodes; crows, the corners'): its number, or None
    /// where no conductor joins its two ends.
    pub fn add(&mut self, t: &Tet10, from: &[u32], to: &[u32], rows: &[Row], crows: &[Row]) -> Option<usize> {
        let nn = t.nodes();
        let mut root: Vec<u32> = (0..nn as u32).collect();
        for (k, q) in t.el.iter().enumerate() {
            if self.sigma[k] > 0.0 {
                for &v in &q[1..] {
                    unite(&mut root, q[0], v);
                }
            }
        }
        for (d, r, _) in rows {
            for &(j, w) in r {
                if w != 0.0 {
                    unite(&mut root, *d, j);
                }
            }
        }
        // each piece's ends: 1 from's, 2 to's
        let mut ends = vec![0u8; nn];
        for &v in from {
            let r = find(&mut root, v);
            ends[r as usize] |= 1;
        }
        for &v in to {
            let r = find(&mut root, v);
            ends[r as usize] |= 2;
        }
        if !ends.contains(&3) {
            return None;
        }
        let mut fixed = vec![f64::NAN; nn];
        for v in 0..nn as u32 {
            if ends[find(&mut root, v) as usize] == 0 {
                fixed[v as usize] = 0.0;
            }
        }
        for &v in to {
            fixed[v as usize] = 0.0;
        }
        for &v in from {
            fixed[v as usize] = 1.0;
        }
        let (ne, nf) = (t.el.len(), t.faces.len());
        let z = |n: usize| vec![0.0; n];
        let mut h = Heat::new(t, self.sigma.clone(), z(ne), z(ne), z(nf), z(nf), z(nf), z(nf), Vec::new(), 0.0, fixed);
        if !rows.is_empty() {
            // (a node held follows nothing)
            let ties = Ties::resolved(rows.iter().filter(|r| !h.held[r.0 as usize]).cloned().collect(), nn);
            let cties = Ties::resolved(crows.iter().filter(|r| !h.held[r.0 as usize]).cloned().collect(), t.corners);
            h = h.joined(Joins { ties, cties, faces: Vec::new() });
        }
        self.ends.push(h);
        self.last.push(Vec::new());
        self.scale.push(0.0);
        Some(self.ends.len() - 1)
    }

    /// Sets each element's conductivity, S/mm (as the conductors warm).
    pub fn set_sigma(&mut self, sigma: Vec<f64>) {
        for h in &mut self.ends {
            h.set_k(sigma.clone());
        }
        self.sigma = sigma;
    }

    /// Current i's potential with 1 V across its ends (each node's, V; from the last one found), by conjugate gradients
    /// to the relative residual tol (of its first solve's first) in at most max iterations: the potential, the
    /// conductance between its ends (S), the iterations and whether it converged.
    pub fn solve(&mut self, t: &Tet10, i: usize, tol: f64, max: usize) -> (Vec<f64>, f64, usize, bool) {
        let start = if self.last[i].is_empty() { vec![0.0; t.nodes()] } else { std::mem::take(&mut self.last[i]) };
        let r = self.ends[i].held_residual(t, &start);
        if self.scale[i] == 0.0 {
            self.scale[i] = r;
        }
        let tol = if r > 0.0 { tol * self.scale[i] / r } else { 1.0 };
        let s = self.ends[i].steady(t, &start, tol, max);
        let g: f64 = self.ends[i].energy(t, &s.temps).iter().sum();
        self.last[i] = s.temps.clone();
        (s.temps, g, s.iterations, s.converged)
    }

    /// The heat the potential phi (each node's, V; the followers' filled in) makes in each element, W: σ·∫|∇φ|² dV.
    pub fn power(&self, t: &Tet10, phi: &[f64]) -> Vec<f64> {
        match self.ends.first() {
            Some(h) => h.energy(t, phi),
            None => vec![0.0; t.el.len()],
        }
    }

    /// How dense the current the potential phi drives runs in each element, at its middle, A/mm²: σ·|∇φ|.
    pub fn density(&self, t: &Tet10, phi: &[f64]) -> Vec<f64> {
        match self.ends.first() {
            Some(h) => h.density(t, phi),
            None => vec![0.0; t.el.len()],
        }
    }
}
