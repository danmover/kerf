//! Sparse symmetric positive definite systems in small dense blocks, one block per mesh node (six freedoms a node for
//! shells and beams), solved by a multifrontal Cholesky in nested-dissection order: made for walls and frames, a
//! surface mesh of thousands of nodes, where an iterative solve crawls on the stiff-in-plane, soft-in-bending
//! equations of a thin wall.
//!
//! The order is src/analysis/fe/sparse.ts's: the nodes split in halves by planes across the axis that parts them
//! with the fewest nodes between, each half numbered before the nodes that separate them, so eliminating one half
//! never fills in the other. The symbolic pass finds each factor column's rows (the elimination tree's column
//! structures) and gathers runs of columns that share them into supernodes. The numeric pass then factors each
//! supernode's front (its columns, the matrix's entries there and its children's updates added in) as one dense
//! matrix, so nearly all the work is dense products of a few hundred numbers a side, done in tiles the compiler turns
//! into vector instructions.

use std::cmp::Ordering;
use std::sync::Mutex;

use crate::pool::{each, threads, Out};

const LEAF: usize = 48;

/// The links of a mesh's nodes in compressed rows (each node's neighbours, without itself, in order).
pub fn node_links(n: usize, elements: &[[u32; 3]], extra: &[(u32, u32)]) -> (Vec<usize>, Vec<u32>) {
    let mut sets: Vec<Vec<u32>> = vec![Vec::new(); n];
    for e in elements {
        for a in 0..3 {
            for b in 0..3 {
                if a != b && e[a] != e[b] {
                    sets[e[a] as usize].push(e[b]);
                }
            }
        }
    }
    for &(a, b) in extra {
        if a != b {
            sets[a as usize].push(b);
            sets[b as usize].push(a);
        }
    }
    let mut ptr = vec![0usize; n + 1];
    let mut idx = Vec::new();
    for v in 0..n {
        let s = &mut sets[v];
        s.sort_unstable();
        s.dedup();
        idx.extend_from_slice(s);
        ptr[v + 1] = idx.len();
    }
    (ptr, idx)
}

struct Dissect<'a> {
    pos: &'a [f64],
    ptr: &'a [usize],
    idx: &'a [u32],
    mark: Vec<usize>,
    stamp: usize,
    out: Vec<u32>,
}

impl Dissect<'_> {
    /// Splits nodes in order along an axis before the s-th: marks the halves, and gives the nodes of one half that
    /// touch the other (from the half with fewer of them: they separate the halves) and the sizes of the halves
    /// without them.
    fn cut(&mut self, sorted: &[u32], s: usize) -> (Vec<u32>, usize, usize) {
        let (left, right) = (self.stamp, self.stamp + 1);
        self.stamp += 2;
        for (i, &v) in sorted.iter().enumerate() {
            self.mark[v as usize] = if i < s { left } else { right };
        }
        let (mut sep_l, mut sep_r) = (Vec::new(), Vec::new());
        for &v in sorted {
            let own = self.mark[v as usize];
            let other = if own == left { right } else { left };
            for p in self.ptr[v as usize]..self.ptr[v as usize + 1] {
                if self.mark[self.idx[p] as usize] == other {
                    if own == left {
                        sep_l.push(v);
                    } else {
                        sep_r.push(v);
                    }
                    break;
                }
            }
        }
        if sep_l.len() <= sep_r.len() {
            let a = s - sep_l.len();
            (sep_l, a, sorted.len() - s)
        } else {
            let b = sorted.len() - s - sep_r.len();
            (sep_r, s, b)
        }
    }

    fn rec(&mut self, nodes: Vec<u32>) {
        if nodes.len() <= LEAF {
            self.out.extend_from_slice(&nodes);
            return;
        }
        let (mut lo, mut hi) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
        for &v in &nodes {
            for c in 0..3 {
                let x = self.pos[3 * v as usize + c];
                if x < lo[c] {
                    lo[c] = x;
                }
                if x > hi[c] {
                    hi[c] = x;
                }
            }
        }
        let ext = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
        let tol = 1e-9 * ext[0].max(ext[1]).max(ext[2]);
        let mut axes = [0usize, 1, 2];
        axes.sort_by(|&a, &b| ext[b].partial_cmp(&ext[a]).unwrap_or(Ordering::Equal));
        // a plane across each axis the nodes spread along, at the change of coordinate nearest their middle (never
        // through nodes in one plane, as a flat wall's are across its thickness): keep the cut whose separator is
        // smallest for the nodes it parts, so a wall with a member standing out of it is not cut along the member
        let pos = self.pos;
        let n = nodes.len();
        let half = n >> 1;
        let mut best: Option<(f64, Vec<u32>, usize)> = None;
        for ax in axes {
            if !(ext[ax] > tol) {
                continue;
            }
            let mut sorted = nodes.clone();
            sorted.sort_by(|&a, &b| pos[3 * a as usize + ax].partial_cmp(&pos[3 * b as usize + ax]).unwrap_or(Ordering::Equal));
            let steps = |i: usize| i >= 1 && i < n && pos[3 * sorted[i] as usize + ax] - pos[3 * sorted[i - 1] as usize + ax] > tol;
            let Some(s) = (0..n).find_map(|d| if d <= half && steps(half - d) { Some(half - d) } else if steps(half + d) { Some(half + d) } else { None })
            else {
                continue;
            };
            let (sep, a, b) = self.cut(&sorted, s);
            if a.min(b) == 0 {
                continue;
            }
            let score = sep.len() as f64 / a.min(b) as f64;
            if best.as_ref().map_or(true, |w| score < w.0) {
                best = Some((score, sorted, s));
            }
        }
        // no cut separates anything (every node touches the other half): stop dividing here
        let Some((_, sorted, s)) = best else {
            self.out.extend_from_slice(&nodes);
            return;
        };
        let (sep, _, _) = self.cut(&sorted, s);
        let (left, right) = (self.stamp - 2, self.stamp - 1);
        let sm = self.stamp;
        self.stamp += 1;
        for &v in &sep {
            self.mark[v as usize] = sm;
        }
        let (mut a, mut b) = (Vec::new(), Vec::new());
        for &v in &sorted {
            let m = self.mark[v as usize];
            if m == left {
                a.push(v);
            } else if m == right {
                b.push(v);
            }
        }
        self.rec(a);
        self.rec(b);
        self.out.extend_from_slice(&sep);
    }
}

/// Nested-dissection order of a mesh's nodes from their positions and links: order[k] is the node numbered k.
pub fn dissect(pos: &[f64], n: usize, ptr: &[usize], idx: &[u32]) -> Vec<u32> {
    let mut d = Dissect { pos, ptr, idx, mark: vec![usize::MAX; n], stamp: 0, out: Vec::with_capacity(n) };
    d.rec((0..n as u32).collect());
    d.out
}

/// The structure of a node-blocked SPD system: its fill-reducing order, the blocks of its lower triangle, and the
/// supernodes its Cholesky factor is made of. Matrices on it share the structure; factor() solves them.
pub struct Structure {
    /// nodes, and freedoms a node
    pub n: usize,
    pub b: usize,
    /// order[k]: the node numbered k; inv[node]: its number
    pub order: Vec<u32>,
    pub inv: Vec<u32>,
    /// the matrix's own lower blocks per column (in the new numbering), diagonal first
    pub a_ptr: Vec<usize>,
    pub a_row: Vec<u32>,
    /// supernode s: columns sn[s]..sn[s+1]; its front's rows (blocks) f_row[f_ptr[s]..f_ptr[s+1]], its own first
    sn: Vec<usize>,
    f_ptr: Vec<usize>,
    f_row: Vec<u32>,
    /// the supernodes whose updates each one takes, and the one each gives its update to (usize::MAX: none)
    kids_ptr: Vec<usize>,
    kids: Vec<u32>,
    sn_parent: Vec<usize>,
    /// where each supernode's columns of the factor begin (numbers), and how many there are in all
    l_off: Vec<usize>,
    pub l_len: usize,
}

impl Structure {
    pub fn new(n: usize, b: usize, pos: &[f64], ptr: &[usize], idx: &[u32]) -> Structure {
        let order = dissect(pos, n, ptr, idx);
        let mut inv = vec![0u32; n];
        for (k, &v) in order.iter().enumerate() {
            inv[v as usize] = k as u32;
        }
        // lower structure of the matrix, renumbered
        let mut a_ptr = vec![0usize; n + 1];
        let mut a_row: Vec<u32> = Vec::with_capacity(idx.len() / 2 + n);
        for j in 0..n {
            let v = order[j] as usize;
            let start = a_row.len();
            a_row.push(j as u32);
            for p in ptr[v]..ptr[v + 1] {
                let i = inv[idx[p] as usize];
                if i as usize > j {
                    a_row.push(i);
                }
            }
            a_row[start + 1..].sort_unstable();
            a_ptr[j + 1] = a_row.len();
        }
        // elimination tree (Liu), from each row's links to earlier columns
        let none = usize::MAX;
        let mut parent = vec![none; n];
        let mut ancestor = vec![none; n];
        for k in 0..n {
            let v = order[k] as usize;
            for p in ptr[v]..ptr[v + 1] {
                let mut i = inv[idx[p] as usize] as usize;
                while i != none && i < k {
                    let next = ancestor[i];
                    ancestor[i] = k;
                    if next == none {
                        parent[i] = k;
                    }
                    i = next;
                }
            }
        }
        // each factor column: the matrix's column and its children's columns below their own row
        let mut child_head = vec![none; n];
        let mut child_next = vec![none; n];
        let mut nkids = vec![0u32; n];
        for j in (0..n).rev() {
            if parent[j] != none {
                child_next[j] = child_head[parent[j]];
                child_head[parent[j]] = j;
                nkids[parent[j]] += 1;
            }
        }
        let mut l_ptr = vec![0usize; n + 1];
        let mut l_row: Vec<u32> = Vec::new();
        let mut seen = vec![none; n];
        let mut rows: Vec<u32> = Vec::new();
        for j in 0..n {
            rows.clear();
            seen[j] = j;
            rows.push(j as u32);
            for q in a_ptr[j] + 1..a_ptr[j + 1] {
                seen[a_row[q] as usize] = j;
                rows.push(a_row[q]);
            }
            let mut c = child_head[j];
            while c != none {
                for q in l_ptr[c] + 1..l_ptr[c + 1] {
                    let r = l_row[q] as usize;
                    if seen[r] != j {
                        seen[r] = j;
                        rows.push(r as u32);
                    }
                }
                c = child_next[c];
            }
            rows.sort_unstable();
            l_row.extend_from_slice(&rows);
            l_ptr[j + 1] = l_row.len();
        }
        // supernodes: a column joins the one before when it is that one's parent, its only child's, and its rows
        // are the earlier one's less that one's own
        let mut sn = vec![0usize];
        for j in 1..n {
            let joins = parent[j - 1] == j && nkids[j] == 1 && l_ptr[j] - l_ptr[j - 1] == l_ptr[j + 1] - l_ptr[j] + 1;
            if !joins {
                sn.push(j);
            }
        }
        sn.push(n);
        let ns = sn.len() - 1;
        let mut sn_of = vec![0u32; n];
        for s in 0..ns {
            for j in sn[s]..sn[s + 1] {
                sn_of[j] = s as u32;
            }
        }
        let mut f_ptr = vec![0usize; ns + 1];
        let mut f_row = Vec::new();
        let mut l_off = vec![0usize; ns + 1];
        let mut kid_count = vec![0usize; ns + 1];
        let mut sn_parent = vec![none; ns];
        for s in 0..ns {
            let j = sn[s];
            f_row.extend_from_slice(&l_row[l_ptr[j]..l_ptr[j + 1]]);
            f_ptr[s + 1] = f_row.len();
            let (m, c) = (b * (l_ptr[j + 1] - l_ptr[j]), b * (sn[s + 1] - sn[s]));
            l_off[s + 1] = l_off[s] + m * c;
            let last = sn[s + 1] - 1;
            if parent[last] != none {
                let p = sn_of[parent[last]] as usize;
                sn_parent[s] = p;
                kid_count[p + 1] += 1;
            }
        }
        for s in 0..ns {
            kid_count[s + 1] += kid_count[s];
        }
        let kids_ptr = kid_count.clone();
        let mut fill = kid_count;
        let mut kids = vec![0u32; kids_ptr[ns]];
        for s in 0..ns {
            if sn_parent[s] != none {
                let p = sn_parent[s];
                kids[fill[p]] = s as u32;
                fill[p] += 1;
            }
        }
        let l_len = l_off[ns];
        Structure { n, b, order, inv, a_ptr, a_row, sn, f_ptr, f_row, kids_ptr, kids, sn_parent, l_off, l_len }
    }

    /// supernodes in the factor
    pub fn supernodes(&self) -> usize {
        self.sn.len() - 1
    }

    /// Multiplications and additions the numeric factor takes, and the largest front's freedoms.
    pub fn work(&self) -> (f64, usize) {
        let (mut w, mut big) = (0.0, 0);
        for s in 0..self.supernodes() {
            let m = (self.b * (self.f_ptr[s + 1] - self.f_ptr[s])) as f64;
            let c = (self.b * (self.sn[s + 1] - self.sn[s])) as f64;
            // the columns' own Cholesky, the rows below them, and the update
            w += c * c * c / 3.0 + c * c * (m - c) + c * (m - c) * (m - c);
            big = big.max(m as usize);
        }
        (w, big)
    }

    /// Where block (row node a, column node b) of the lower triangle lies, and whether it is stored transposed.
    pub fn slot(&self, a: u32, b: u32) -> Option<(usize, bool)> {
        let (mut i, mut j) = (self.inv[a as usize], self.inv[b as usize]);
        let t = i < j;
        if t {
            std::mem::swap(&mut i, &mut j);
        }
        let (lo, hi) = (self.a_ptr[j as usize], self.a_ptr[j as usize + 1]);
        self.a_row[lo..hi].binary_search(&i).ok().map(|p| (lo + p, t))
    }

    /// A matrix of zeros on this structure (B × B numbers a block, row-major).
    pub fn zeros(&self) -> Vec<f64> {
        vec![0.0; self.b * self.b * self.a_row.len()]
    }

    /// Adds an element's matrix (nodes.len() × B square, row-major, in the nodes' order) to `val`.
    pub fn add_element(&self, val: &mut [f64], nodes: &[u32], ke: &[f64]) {
        let b = self.b;
        let bb = b * b;
        let m = nodes.len();
        let nn = m * b;
        for a in 0..m {
            for c in 0..m {
                let (i, j) = (self.inv[nodes[a] as usize], self.inv[nodes[c] as usize]);
                if i < j || (i == j && a > c && nodes[a] == nodes[c]) {
                    continue;
                }
                let (lo, hi) = (self.a_ptr[j as usize], self.a_ptr[j as usize + 1]);
                let p = lo + self.a_row[lo..hi].binary_search(&i).expect("element nodes are linked");
                let o = p * bb;
                for r in 0..b {
                    let row = (a * b + r) * nn + c * b;
                    for k in 0..b {
                        val[o + r * b + k] += ke[row + k];
                    }
                }
            }
        }
    }

    /// Adds k to entry (row freedom r of node a, column freedom c of node b) and its mirror.
    pub fn add_entry(&self, val: &mut [f64], a: u32, r: usize, b: u32, c: usize, k: f64) -> bool {
        let bs = self.b;
        let Some((p, t)) = self.slot(a, b) else { return false };
        let o = p * bs * bs;
        if a == b {
            val[o + r * bs + c] += k;
            if r != c {
                val[o + c * bs + r] += k;
            }
        } else if t {
            val[o + c * bs + r] += k;
        } else {
            val[o + r * bs + c] += k;
        }
        true
    }

    /// y = A x, both by mesh node (x[B·node + freedom]).
    pub fn mul(&self, val: &[f64], x: &[f64], y: &mut [f64]) {
        let b = self.b;
        let bb = b * b;
        y.fill(0.0);
        for j in 0..self.n {
            let nj = self.order[j] as usize;
            for p in self.a_ptr[j]..self.a_ptr[j + 1] {
                let ni = self.order[self.a_row[p] as usize] as usize;
                let o = p * bb;
                for r in 0..b {
                    for c in 0..b {
                        let v = val[o + r * b + c];
                        if v == 0.0 {
                            continue;
                        }
                        y[ni * b + r] += v * x[nj * b + c];
                        if ni != nj {
                            y[nj * b + c] += v * x[ni * b + r];
                        }
                    }
                }
            }
        }
    }
}

/// The Cholesky factor of a matrix on a Structure: each supernode's columns, dense (front rows × own freedoms,
/// column-major).
pub struct Factor {
    l: Vec<f64>,
}

/// Factors the matrix `val` on structure `st`; Err(the first freedom with no stiffness, by mesh node: B·node + freedom).
///
/// Whole subtrees of supernodes go to the threads (none needs another's updates), then the supernodes above them
/// are factored in turn, each front's update split between the threads. Every front is made and factored in the same
/// order whatever the threads, so the factor is the same to the last bit.
pub fn factor(st: &Structure, val: &[f64]) -> Result<Factor, usize> {
    let nsn = st.supernodes();
    let mut l = vec![0.0; st.l_len];
    let mut updates: Vec<Vec<f64>> = vec![Vec::new(); nsn];
    let nt = threads().max(1);
    let (tasks, top) = st.split(nt);
    let lo = Out(l.as_mut_ptr());
    let uo = Out(updates.as_mut_ptr());
    // (supernode, freedom) of the first front that failed
    let failed: Mutex<Option<(usize, usize)>> = Mutex::new(None);
    let fail = |s: usize, dof: usize| {
        let mut f = failed.lock().unwrap_or_else(|e| e.into_inner());
        if f.is_none_or(|(t, _)| s < t) {
            *f = Some((s, dof));
        }
    };
    if !tasks.is_empty() {
        // the subtrees to the threads, largest first, each to the thread with the least work so far
        let mut load = vec![0.0f64; nt];
        let mut mine: Vec<Vec<usize>> = vec![Vec::new(); nt];
        for (k, task) in tasks.iter().enumerate() {
            let t = (0..nt).min_by(|&a, &b| load[a].partial_cmp(&load[b]).unwrap_or(Ordering::Equal)).unwrap_or(0);
            load[t] += task.0;
            mine[t].push(k);
        }
        each(nt, &|t| {
            let (lo, uo) = (lo, uo);
            let mut pos = vec![0u32; st.n];
            for &k in &mine[t] {
                for &s in &tasks[k].1 {
                    // SAFETY: a subtree's supernodes write their own columns of the factor and their own updates,
                    // and read only their children's, all in the same subtree
                    if let Err(dof) = unsafe { front(st, val, s, &mut pos, lo, uo, 1) } {
                        fail(s, dof);
                        break;
                    }
                }
            }
        });
    }
    if let Some((_, dof)) = *failed.lock().unwrap_or_else(|e| e.into_inner()) {
        return Err(dof);
    }
    let mut pos = vec![0u32; st.n];
    for &s in &top {
        // SAFETY: one supernode at a time; its children are all done
        unsafe { front(st, val, s, &mut pos, lo, uo, nt) }?;
    }
    Ok(Factor { l })
}

impl Structure {
    /// Subtrees of the supernode tree for `nt` threads, each with its work and its supernodes children first, and the
    /// supernodes above them in order: the largest subtree is split (its root goes above) until each is small
    /// enough to balance the threads.
    fn split(&self, nt: usize) -> (Vec<(f64, Vec<usize>)>, Vec<usize>) {
        let nsn = self.supernodes();
        if nt < 2 {
            return (Vec::new(), (0..nsn).collect());
        }
        // each supernode's own work and its subtree's
        let mut sub = vec![0.0f64; nsn];
        let mut total = 0.0;
        for s in 0..nsn {
            let m = (self.b * (self.f_ptr[s + 1] - self.f_ptr[s])) as f64;
            let c = (self.b * (self.sn[s + 1] - self.sn[s])) as f64;
            let own = c * c * c / 3.0 + c * c * (m - c) + c * (m - c) * (m - c) + m * m;
            sub[s] += own;
            total += own;
            if self.sn_parent[s] != usize::MAX {
                let p = self.sn_parent[s];
                sub[p] += sub[s];
            }
        }
        let mut roots: Vec<usize> = (0..nsn).filter(|&s| self.sn_parent[s] == usize::MAX).collect();
        let mut top = Vec::new();
        let limit = total / (3 * nt) as f64;
        loop {
            let Some((k, &r)) = roots.iter().enumerate().max_by(|a, b| sub[*a.1].partial_cmp(&sub[*b.1]).unwrap_or(Ordering::Equal)) else { break };
            if sub[r] <= limit || roots.len() >= 16 * nt {
                break;
            }
            roots.swap_remove(k);
            top.push(r);
            for &c in &self.kids[self.kids_ptr[r]..self.kids_ptr[r + 1]] {
                roots.push(c as usize);
            }
        }
        top.sort_unstable();
        roots.sort_unstable_by(|a, b| sub[*b].partial_cmp(&sub[*a]).unwrap_or(Ordering::Equal));
        let tasks = roots
            .iter()
            .map(|&r| {
                // the subtree, children before their parents
                let mut list = Vec::new();
                let mut stack = vec![(r, false)];
                while let Some((s, done)) = stack.pop() {
                    if done {
                        list.push(s);
                        continue;
                    }
                    stack.push((s, true));
                    for &c in self.kids[self.kids_ptr[s]..self.kids_ptr[s + 1]].iter().rev() {
                        stack.push((c as usize, false));
                    }
                }
                (sub[r], list)
            })
            .collect();
        (tasks, top)
    }
}

/// Makes and factors supernode s's front: the matrix's entries in its columns and its children's updates, then its
/// columns of the factor into `l` and its update for its parent into `updates[s]`, the update on `nt` threads.
///
/// # Safety
/// No other thread may touch supernode s's columns of the factor, its update or its children's updates meanwhile.
unsafe fn front(st: &Structure, val: &[f64], s: usize, pos: &mut [u32], l: Out<f64>, updates: Out<Vec<f64>>, nt: usize) -> Result<(), usize> {
    let b = st.b;
    let bb = b * b;
    let (c0, c1) = (st.sn[s], st.sn[s + 1]);
    let rows = &st.f_row[st.f_ptr[s]..st.f_ptr[s + 1]];
    let (mb, nsb) = (rows.len(), c1 - c0);
    let (m, ns) = (b * mb, b * nsb);
    for (k, &r) in rows.iter().enumerate() {
        pos[r as usize] = k as u32;
    }
    let mut f = vec![0.0; m * m];
    // the matrix's own entries in these columns
    let mut d0 = Vec::with_capacity(ns);
    for c in c0..c1 {
        let jc = c - c0;
        for p in st.a_ptr[c]..st.a_ptr[c + 1] {
            let kr = pos[st.a_row[p] as usize] as usize;
            let o = p * bb;
            for jj in 0..b {
                let col = (jc * b + jj) * m + kr * b;
                for ii in 0..b {
                    f[col + ii] += val[o + ii * b + jj];
                }
            }
            if p == st.a_ptr[c] {
                for jj in 0..b {
                    d0.push(val[o + jj * b + jj].abs());
                }
            }
        }
    }
    // the children's updates, added in where their rows lie in this front
    for &ch in &st.kids[st.kids_ptr[s]..st.kids_ptr[s + 1]] {
        let ch = ch as usize;
        let crow = &st.f_row[st.f_ptr[ch]..st.f_ptr[ch + 1]];
        let cns = st.sn[ch + 1] - st.sn[ch];
        let up = std::mem::take(&mut *updates.at().add(ch));
        let ub = crow.len() - cns;
        let mu = b * ub;
        for kc in 0..ub {
            let tc = pos[crow[cns + kc] as usize] as usize;
            for jj in 0..b {
                let ucol = (kc * b + jj) * mu;
                let fcol = (tc * b + jj) * m;
                for kr in kc..ub {
                    let tr = pos[crow[cns + kr] as usize] as usize;
                    let i0 = if kr == kc { jj } else { 0 };
                    for ii in i0..b {
                        f[fcol + tr * b + ii] += up[ucol + kr * b + ii];
                    }
                }
            }
        }
    }
    if let Err(c) = partial_cholesky(&mut f, m, ns, &d0, nt) {
        let node = st.order[c0 + c / b] as usize;
        return Err(node * b + c % b);
    }
    // the factor's columns, and the update for the parent
    std::ptr::copy_nonoverlapping(f.as_ptr(), l.at().add(st.l_off[s]), m * ns);
    if m > ns {
        let mu = m - ns;
        let mut up = vec![0.0; mu * mu];
        for j in 0..mu {
            up[j * mu + j..(j + 1) * mu].copy_from_slice(&f[(ns + j) * m + ns + j..(ns + j + 1) * m]);
        }
        *updates.at().add(s) = up;
    }
    Ok(())
}

/// Tile edge of the dense kernels.
const NB: usize = 32;

/// Factors the first `ns` columns of the m × m front `f` (lower triangle, column-major), leaving their columns of
/// the factor in place and the rest of the front updated by them. Err(c): column c has no stiffness left (against
/// `d0`, its diagonal in the matrix).
fn partial_cholesky(f: &mut [f64], m: usize, ns: usize, d0: &[f64], nt: usize) -> Result<(), usize> {
    let mut jb = 0;
    while jb < ns {
        let nb = NB.min(ns - jb);
        // the panel's columns, each made from the panel's earlier ones (columns left of the panel are in already)
        for j in jb..jb + nb {
            let (left, right) = f.split_at_mut(j * m);
            let cj = &mut right[..m];
            for k in jb..j {
                let ck = &left[k * m..(k + 1) * m];
                let a = ck[j];
                if a != 0.0 {
                    for i in j..m {
                        cj[i] -= ck[i] * a;
                    }
                }
            }
            let v = cj[j];
            if !(v > 1e-11 * d0[j]) || !(v > 0.0) {
                return Err(j);
            }
            let d = v.sqrt();
            cj[j] = d;
            let r = 1.0 / d;
            for x in &mut cj[j + 1..m] {
                *x *= r;
            }
        }
        // everything right of the panel: on the threads where it is big, each a band of columns of equal work
        let j0 = jb + nb;
        if nt > 1 && m - j0 >= 192 {
            let fo = Out(f.as_mut_ptr());
            let w = (m - j0) as f64;
            let cut = |k: usize| if k >= nt { m } else { (j0 + (w * (1.0 - (1.0 - k as f64 / nt as f64).sqrt())) as usize / 4 * 4).min(m) };
            each(nt, &|t| {
                let fo = fo;
                let (a, z) = (cut(t), cut(t + 1));
                if a < z {
                    // SAFETY: each thread writes its own columns a..z, and reads the panel's, which none writes
                    unsafe { update_cols(fo.at(), m, jb, j0, a, z) };
                }
            });
        } else {
            update(f, m, jb, j0, j0);
        }
        jb = j0;
    }
    Ok(())
}

/// f[i, j] -= Σ_{k0 ≤ k < k1} f[i, k]·f[j, k] for j0 ≤ j ≤ i < m: the lower triangle right of columns k0..k1.
fn update(f: &mut [f64], m: usize, k0: usize, k1: usize, j0: usize) {
    // SAFETY: the whole front is ours
    unsafe { update_cols(f.as_mut_ptr(), m, k0, k1, j0, m) }
}

/// update() for columns ja..jz only (ja a multiple of 4 from k1, or k1; jz the next such, or m).
///
/// # Safety
/// `f` holds m × m numbers; nothing else writes columns ja..jz or reads them, nor writes columns k0..k1, meanwhile.
unsafe fn update_cols(f: *mut f64, m: usize, k0: usize, k1: usize, ja: usize, jz: usize) {
    let mut j = ja;
    while j < jz {
        let jw = 4.min(jz - j);
        let mut i = j;
        while i < m {
            let iw = 4.min(m - i);
            let mut acc = [[0.0f64; 4]; 4];
            if iw == 4 && jw == 4 {
                for k in k0..k1 {
                    let col = f.add(k * m);
                    let a: [f64; 4] = std::ptr::read_unaligned(col.add(i) as *const [f64; 4]);
                    let bj: [f64; 4] = std::ptr::read_unaligned(col.add(j) as *const [f64; 4]);
                    for c in 0..4 {
                        for r in 0..4 {
                            acc[c][r] += a[r] * bj[c];
                        }
                    }
                }
            } else {
                for k in k0..k1 {
                    let col = f.add(k * m);
                    for c in 0..jw {
                        let bj = *col.add(j + c);
                        for r in 0..iw {
                            acc[c][r] += *col.add(i + r) * bj;
                        }
                    }
                }
            }
            for c in 0..jw {
                let col = f.add((j + c) * m);
                for r in 0..iw {
                    if i + r >= j + c {
                        *col.add(i + r) -= acc[c][r];
                    }
                }
            }
            i += 4;
        }
        j += 4;
    }
}

impl Factor {
    /// Solves A x = b in place (x by mesh node: x[B·node + freedom]).
    pub fn solve(&self, st: &Structure, x: &mut [f64]) {
        let b = st.b;
        let n = st.n;
        let mut y = vec![0.0; n * b];
        for k in 0..n {
            let v = st.order[k] as usize;
            y[k * b..(k + 1) * b].copy_from_slice(&x[v * b..(v + 1) * b]);
        }
        let nsn = st.supernodes();
        // L y = b
        for s in 0..nsn {
            let (c0, c1) = (st.sn[s], st.sn[s + 1]);
            let rows = &st.f_row[st.f_ptr[s]..st.f_ptr[s + 1]];
            let (m, ns) = (b * rows.len(), b * (c1 - c0));
            let l = &self.l[st.l_off[s]..st.l_off[s + 1]];
            let y0 = c0 * b;
            for j in 0..ns {
                let col = &l[j * m..(j + 1) * m];
                let v = y[y0 + j] / col[j];
                y[y0 + j] = v;
                for i in j + 1..ns {
                    y[y0 + i] -= col[i] * v;
                }
                for (kr, &r) in rows.iter().enumerate().skip(c1 - c0) {
                    let g = r as usize * b;
                    for ii in 0..b {
                        y[g + ii] -= col[kr * b + ii] * v;
                    }
                }
            }
        }
        // Lᵀ x = y
        for s in (0..nsn).rev() {
            let (c0, c1) = (st.sn[s], st.sn[s + 1]);
            let rows = &st.f_row[st.f_ptr[s]..st.f_ptr[s + 1]];
            let (m, ns) = (b * rows.len(), b * (c1 - c0));
            let l = &self.l[st.l_off[s]..st.l_off[s + 1]];
            let y0 = c0 * b;
            for j in (0..ns).rev() {
                let col = &l[j * m..(j + 1) * m];
                let mut v = y[y0 + j];
                for (kr, &r) in rows.iter().enumerate().skip(c1 - c0) {
                    let g = r as usize * b;
                    for ii in 0..b {
                        v -= col[kr * b + ii] * y[g + ii];
                    }
                }
                for i in j + 1..ns {
                    v -= col[i] * y[y0 + i];
                }
                y[y0 + j] = v / col[j];
            }
        }
        for k in 0..n {
            let v = st.order[k] as usize;
            x[v * b..(v + 1) * b].copy_from_slice(&y[k * b..(k + 1) * b]);
        }
    }
}
